import fs from 'node:fs/promises';
import path from 'node:path';
import {
  missingPerfAppMetric,
  missingPerfSnapshotAppError,
  settlePerfMetric,
  unsupportedPerfMemoryArtifact,
} from '@agent-device/contracts/perf-runtime-operation-builder';
import type { PerfData, PerfRuntimeOperations } from '@agent-device/contracts/perf-runtime';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { AppError } from '@agent-device/kernel/errors';
import type { InstanceClient, MemoryReport } from '@limrun/api/ios-client';
import type { PerformanceSample } from '@limrun/api/resources/session-artifacts';
import { scrubInstanceCommandFailure } from './instance-error-scrubbing.ts';

export type LimrunIosPerfOperations = Pick<
  PerfRuntimeOperations,
  'perfMemorySample' | 'perfMemorySnapshot'
>;

/** The live iOS session a perf read talks to: its instance client and the token it authenticates with. */
export type LimrunIosPerfSession = Readonly<{
  platform: 'ios';
  client: Pick<InstanceClient, 'streamPerformance' | 'memoryReport'>;
  token: string;
}>;

/** The instance samples each running app once a second, so a live sample is at most this far away. */
const LIVE_SAMPLE_WAIT_MS = 5_000;
const MEMORY_REPORT_KIND = 'memory-report';

const MEMORY_SAMPLING = Object.freeze({
  method: 'limrun-performance-stream',
  description:
    "Physical memory footprint of the app process from the Limrun instance's once-a-second performance samples: the figure Xcode's memory gauge and the iOS memory limit use. Footprint is not resident memory (RSS), so it does not compare with local iOS simulator samples.",
  unit: 'bytes',
  primaryField: 'footprintBytes',
});

const MEMORY_REPORT_SUPPORT: PerfData = Object.freeze({
  platform: 'ios',
  defaultKind: MEMORY_REPORT_KIND,
  memoryReport: true,
  memgraph: false,
  androidHprof: false,
  heapprofd: false,
});

/**
 * Binds each read to the session live when it runs, so a lease that ends after binding refuses the
 * read instead of reaching an instance it no longer owns.
 */
export function createLimrunIosPerfOperations(
  resolveSession: () => LimrunIosPerfSession | Readonly<{ platform: 'android' }> | undefined,
  signal: AbortSignal,
): LimrunIosPerfOperations {
  const requireSession = () => {
    signal.throwIfAborted();
    const session = resolveSession();
    if (session?.platform !== 'ios')
      throw new AppError('DEVICE_NOT_FOUND', 'Limrun iOS session is unavailable');
    return session;
  };
  return {
    perfMemorySample: async ({ appId }) => {
      const session = requireSession();
      const metric = appId
        ? await settlePerfMetric(readMemorySample(session, appId, signal))
        : missingPerfAppMetric('Limrun iOS', 'bundle ID');
      // A canceled read is a canceled request, not an unavailable metric.
      signal.throwIfAborted();
      return { metric, sampling: MEMORY_SAMPLING };
    },
    perfMemorySnapshot: async ({ appId, kind, outPath, artifactsDir }) => {
      const resolvedKind = kind ?? MEMORY_REPORT_KIND;
      if (resolvedKind !== MEMORY_REPORT_KIND) {
        return unsupportedPerfMemoryArtifact(
          'Limrun iOS',
          resolvedKind,
          MEMORY_REPORT_SUPPORT,
          'Use perf memory snapshot --kind memory-report on Limrun iOS. Limrun does not export memgraph files.',
        );
      }
      if (!appId) throw missingPerfSnapshotAppError();
      const session = requireSession();
      const report = await awaitWithSignal(
        session.client
          .memoryReport({ bundleId: appId })
          .catch(async (error: unknown) => await throwProfilingFailure(error, session, appId)),
        signal,
      );
      const outputPath =
        outPath ?? path.join(artifactsDir, `memory-report-${timestampToken()}.txt`);
      const text = formatMemoryReport(report);
      const { publishDurableFileSync } = await import('@agent-device/host-kit/file');
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      // The publish is synchronous: it writes an exclusive 0600 sibling and renames it over the
      // destination, so a request canceled before this check leaves any existing file untouched, and
      // nothing can cancel between the check and the rename.
      signal.throwIfAborted();
      publishDurableFileSync({ destination: outputPath, contents: text, mode: 0o600 });
      return {
        artifact: {
          available: true,
          kind: MEMORY_REPORT_KIND,
          path: outputPath,
          sizeBytes: Buffer.byteLength(text),
          method: 'limrun-memory-report',
          appBundleId: report.bundleId,
          pid: report.pid,
          footprintBytes: report.footprintBytes,
          peakFootprintBytes: report.peakFootprintBytes,
          ...(report.leakCount === undefined ? {} : { leakCount: report.leakCount }),
          ...(report.leakedBytes === undefined ? {} : { leakedBytes: report.leakedBytes }),
        },
        support: MEMORY_REPORT_SUPPORT,
        sampling: {
          method: 'limrun-memory-report',
          description:
            "Text report of the app process from the simulator's leaks, heap -s, and vmmap --summary tools, run by the Limrun instance. It is not a memgraph file.",
          defaultKind: MEMORY_REPORT_KIND,
          artifactOnly: true,
        },
      };
    },
  };
}

async function readMemorySample(
  session: LimrunIosPerfSession,
  appId: string,
  signal: AbortSignal,
): Promise<object> {
  const sample = await readLiveSample(session, appId, signal);
  return {
    footprintBytes: sample.footprintBytes,
    peakFootprintBytes: sample.peakFootprintBytes,
    pid: sample.pid,
    processStartedAt: new Date(sample.startedAt).toISOString(),
    measuredAt: new Date(sample.ts).toISOString(),
  };
}

/**
 * Opens the instance's performance stream and answers with the app's first sample newer than every
 * sample the instance replayed, so a reading is never one the app's previous run left behind. The
 * stream closes on every outcome: a sample, a stream failure, the wait expiring, or cancellation.
 */
async function readLiveSample(
  session: LimrunIosPerfSession,
  appId: string,
  signal: AbortSignal,
): Promise<PerformanceSample> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let close: (() => void) | undefined;
  let closed = false;
  const stop = () => {
    clearTimeout(timer);
    if (closed) return;
    closed = true;
    close?.();
  };
  const pending = new Promise<PerformanceSample>((resolve, reject) => {
    const settle = (outcome: () => void) => {
      stop();
      outcome();
    };
    timer = setTimeout(() => settle(() => reject(noLiveSampleError(appId))), LIVE_SAMPLE_WAIT_MS);
    // Nothing is live until the instance signals the end of its first replay. Every later sample
    // is newer than that fence, so it was produced after this read began.
    let liveAfterTs: number | undefined;
    let newestTs = Number.NEGATIVE_INFINITY;
    const handle = session.client.streamPerformance({
      onSample: (sample) => {
        const live = liveAfterTs !== undefined && sample.ts > liveAfterTs;
        newestTs = Math.max(newestTs, sample.ts);
        if (live && sample.bundleId === appId && !sample.testRunner) settle(() => resolve(sample));
      },
      onReplayed: () => {
        liveAfterTs ??= newestTs;
      },
      onError: (error) =>
        settle(() => reject(scrubInstanceCommandFailure(error, [`Bearer ${session.token}`]))),
    });
    // A stream that failed while opening has already settled; close it now.
    if (closed) handle();
    else close = handle;
  });
  try {
    return await awaitWithSignal(pending, signal);
  } finally {
    stop();
  }
}

function noLiveSampleError(appId: string): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `No live performance sample arrived for ${appId} within ${LIVE_SAMPLE_WAIT_MS / 1000} seconds.`,
    {
      appBundleId: appId,
      hint: 'Keep the app running, or run open <app> again, then retry. An instance runtime without performance streaming sends no samples.',
    },
  );
}

async function throwProfilingFailure(
  error: unknown,
  session: LimrunIosPerfSession,
  appId: string,
): Promise<never> {
  const { AppProfilingUnavailableError } = await import('@limrun/api/ios-client');
  const scrubbed = scrubInstanceCommandFailure(error, [`Bearer ${session.token}`]);
  if (scrubbed instanceof AppError) throw scrubbed;
  const message = scrubbed instanceof Error ? scrubbed.message : String(scrubbed);
  const status =
    error instanceof AppProfilingUnavailableError ? 404 : readStatus(error as { status?: unknown });
  throw new AppError('COMMAND_FAILED', message, {
    appBundleId: appId,
    ...(status === undefined ? {} : { status }),
    hint: profilingHint(status),
  });
}

function readStatus(error: { status?: unknown } | null | undefined): number | undefined {
  return typeof error?.status === 'number' ? error.status : undefined;
}

function profilingHint(status: number | undefined): string {
  switch (status) {
    case 404:
      return 'This Limrun instance runtime predates memory reports, or the instance has ended.';
    case 409:
      return 'Another stack sample or memory report is running on this instance. Retry after it finishes.';
    case 422:
      return 'The app is not running. Run open <app>, then retry. Only apps you installed can be inspected.';
    default:
      return 'Retry once the instance answers. Only apps you installed can be inspected.';
  }
}

function formatMemoryReport(report: MemoryReport): string {
  const header = [
    `bundleId: ${report.bundleId}`,
    `pid: ${report.pid}`,
    `footprintBytes: ${report.footprintBytes}`,
    `peakFootprintBytes: ${report.peakFootprintBytes}`,
    ...(report.leakCount === undefined ? [] : [`leakCount: ${report.leakCount}`]),
    ...(report.leakedBytes === undefined ? [] : [`leakedBytes: ${report.leakedBytes}`]),
  ];
  return [
    header.join('\n'),
    `== leaks ==\n${report.leaks}`,
    `== heap -s ==\n${report.heap}`,
    `== vmmap --summary ==\n${report.regions}`,
  ].join('\n\n');
}

function timestampToken(): string {
  return new Date().toISOString().replaceAll(/[:.]/g, '-');
}
