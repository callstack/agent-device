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
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { InstanceClient, MemoryReport } from '@limrun/api/ios-client';
import type { PerformanceSample } from '@limrun/api/resources/session-artifacts';
import { readErrorStatus } from './error-text.ts';
import { scrubInstanceCommandFailure } from './instance-error-scrubbing.ts';

export type LimrunIosPerfOperations = Pick<
  PerfRuntimeOperations,
  'perfMemorySample' | 'perfMemorySnapshot'
>;

/** The live iOS session a perf read talks to: its instance client and the token it authenticates with. */
export type LimrunIosPerfSession = Readonly<{
  platform: 'ios';
  /** The instance's own API URL (`status.apiUrl`). */
  apiUrl: string;
  client: Pick<InstanceClient, 'listApps' | 'memoryReport'>;
  token: string;
}>;

/** The instance samples each running app once a second, so a live sample is at most this far away. */
const LIVE_SAMPLE_WAIT_MS = 5_000;
/** Bounds the inventory read that explains a missing sample, so it cannot hold up the answer. */
const INVENTORY_WAIT_MS = 2_000;
const MEMORY_REPORT_KIND = 'memory-report';

/** Why a memory sample of a Limrun iOS app has no figure. */
const LIMRUN_IOS_PERF_REASONS = {
  // The instance samples only apps you installed, so an iOS system app such as Settings has no figure.
  systemAppNotSampled: { reason: 'limrun_perf_system_app_not_sampled' },
  // The app has no process on the instance, so there is nothing to sample.
  appNotRunning: { reason: 'limrun_perf_app_not_running' },
} as const satisfies ReasonTable<'limrun'>;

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
  if (!sample) throw await explainMissingSample(session, appId, signal);
  return {
    footprintBytes: sample.footprintBytes,
    peakFootprintBytes: sample.peakFootprintBytes,
    pid: sample.pid,
    processStartedAt: new Date(sample.startedAt).toISOString(),
    measuredAt: new Date(sample.ts).toISOString(),
  };
}

/**
 * Reads the app's first live sample over one connection to the instance's performance stream. The
 * instance replays recent samples on connect and then sends its replay marker, so only a sample after
 * that marker on the same connection is live. A dropped connection fails the read instead of
 * reconnecting: a resumed connection replays missed samples with no marker before them, and one of
 * those can come from a process that has since exited. The stream closes on every outcome. Returns
 * nothing when the wait ends without a sample of the app.
 */
async function readLiveSample(
  session: LimrunIosPerfSession,
  appId: string,
  signal: AbortSignal,
): Promise<PerformanceSample | undefined> {
  const [{ createEventSource }, { EnvHttpProxyAgent }] = await Promise.all([
    import('eventsource-client'),
    import('undici'),
  ]);
  signal.throwIfAborted();
  // The SDK's own streams reach the instance through the same proxy-aware dispatcher.
  const dispatcher = new EnvHttpProxyAgent();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let source: { close(): void } | undefined;
  let closed = false;
  const stop = () => {
    clearTimeout(timer);
    if (closed) return;
    closed = true;
    source?.close();
    void dispatcher.close().catch(() => {});
  };
  const pending = new Promise<PerformanceSample | undefined>((resolve, reject) => {
    const settle = (outcome: () => void) => {
      if (closed) return;
      stop();
      outcome();
    };
    const fail = (error: unknown) =>
      settle(() => reject(scrubInstanceCommandFailure(error, [`Bearer ${session.token}`])));
    let replayed = false;
    let sawSamples = false;
    timer = setTimeout(
      () =>
        settle(() =>
          sawSamples && !replayed ? reject(replayMarkerMissingError(appId)) : resolve(undefined),
        ),
      LIVE_SAMPLE_WAIT_MS,
    );
    source = createEventSource({
      url: `${session.apiUrl}/session/performance/events`,
      headers: { Authorization: `Bearer ${session.token}` },
      // Global fetch is read per request, so a fetch policy the daemon installs still applies.
      fetch: async (url, init) => {
        const response = await globalThis
          .fetch(url, { ...init, dispatcher } as RequestInit)
          .catch((error: unknown) => {
            fail(error);
            throw error;
          });
        if (!response.ok) fail(streamRefusedError(response.status));
        return response;
      },
      // Fires once per broken connection, whether the request failed or the stream ended, before the
      // client would reconnect.
      onScheduleReconnect: () => fail(streamDroppedError()),
      onMessage: (message) => {
        if (message.event === REPLAYED_EVENT) {
          replayed = true;
          return;
        }
        const sample = parsePerformanceSample(message.data);
        if (!sample) return;
        sawSamples = true;
        if (replayed && sample.bundleId === appId && !sample.testRunner) {
          settle(() => resolve(sample));
        }
      },
    });
    // A connection that failed while opening has already settled; close it now.
    if (closed) source.close();
  });
  try {
    return await awaitWithSignal(pending, signal);
  } finally {
    stop();
  }
}

/**
 * The stream says nothing about an app it does not sample, so the app inventory names the cause. It
 * is read only after the wait, when the app's process state is current.
 */
async function explainMissingSample(
  session: LimrunIosPerfSession,
  appId: string,
  signal: AbortSignal,
): Promise<AppError> {
  const apps = await awaitWithSignal(
    session.client.listApps(),
    AbortSignal.any([signal, AbortSignal.timeout(INVENTORY_WAIT_MS)]),
  ).catch(() => []);
  signal.throwIfAborted();
  const app = apps.find(({ bundleId }) => bundleId === appId);
  if (app?.installType?.toLowerCase() === 'system') return systemAppNotSampledError(appId);
  if (app && app.pid === undefined) return appNotRunningError(appId);
  return noLiveSampleError(appId, 'Keep the app running, or run open <app> again, then retry.');
}

/** The SSE event the instance sends once it has replayed its recent samples. */
const REPLAYED_EVENT = 'replayed';

/** The instance's sample, or nothing for a frame that does not carry one. */
function parsePerformanceSample(data: string): PerformanceSample | undefined {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const sample = value as Record<string, unknown>;
  const numbers = ['ts', 'pid', 'startedAt', 'footprintBytes', 'peakFootprintBytes'] as const;
  if (typeof sample.bundleId !== 'string') return undefined;
  if (!numbers.every((key) => Number.isFinite(sample[key]))) return undefined;
  return value as PerformanceSample;
}

function systemAppNotSampledError(appId: string): AppError {
  return new AppError(
    'UNSUPPORTED_OPERATION',
    `Limrun iOS samples only apps you installed, and ${appId} is an iOS system app.`,
    {
      appBundleId: appId,
      reason: LIMRUN_IOS_PERF_REASONS.systemAppNotSampled.reason,
      hint: 'Open an app you installed, then retry. Retrying with this app will not help.',
    },
  );
}

function appNotRunningError(appId: string): AppError {
  return new AppError('COMMAND_FAILED', `${appId} is not running, so it has no memory to sample.`, {
    appBundleId: appId,
    reason: LIMRUN_IOS_PERF_REASONS.appNotRunning.reason,
    hint: 'Run open <app>, then retry. If the app exits again, read its logs or crash report.',
  });
}

function replayMarkerMissingError(appId: string): AppError {
  return noLiveSampleError(
    appId,
    'This Limrun instance runtime predates live performance samples, so retrying will not help.',
  );
}

function noLiveSampleError(appId: string, hint: string): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `No live performance sample arrived for ${appId} within ${LIVE_SAMPLE_WAIT_MS / 1000} seconds.`,
    { appBundleId: appId, hint },
  );
}

function streamRefusedError(status: number): AppError {
  return new AppError('COMMAND_FAILED', `The performance stream answered HTTP ${status}.`, {
    status,
    hint:
      status === 404
        ? 'This Limrun instance runtime does not serve performance samples, or the instance has ended.'
        : 'Retry once the instance answers.',
  });
}

function streamDroppedError(): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'The performance stream disconnected before a live sample arrived.',
    {
      hint: 'Retry. A sample read never resumes a dropped stream, so it cannot report a stale sample.',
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
  const status = error instanceof AppProfilingUnavailableError ? 404 : readErrorStatus(error);
  throw new AppError('COMMAND_FAILED', message, {
    appBundleId: appId,
    ...(status === undefined ? {} : { status }),
    hint: profilingHint(status),
  });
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
