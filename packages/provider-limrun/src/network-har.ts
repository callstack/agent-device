import { DestinationTunnelHARAssembler } from '@limrun/api/destination-tunnel-har';
import { validateDestinationTunnelSelectors } from '@limrun/api/destination-tunnel';
import { DestinationTunnelSessionError } from '@limrun/api/destination-tunnel-dialer';
import type { DestinationTunnelHAREntry } from '@limrun/api/destination-tunnel-har';
import type { DestinationTunnelInspectionEvent } from '@limrun/api/destination-tunnel-inspection';
import type { DestinationTcpTunnel } from '@limrun/api/destination-tunnel-dialer';
import type { CloudArtifactsResult } from '@agent-device/contracts/observability';
import type { CommittedOutput, OutputReservation } from '@agent-device/contracts/device';
import fs from 'node:fs';
import { redactHarEntry } from '@agent-device/capture-kit/har-redaction';
import { errorMessage } from '@agent-device/kernel/errors';
import { LIMRUN_PROVIDER } from './device.ts';
import { awaitLimrunWithinBudget } from './lifecycle-budget.ts';

/**
 * The Limrun network capture: one destination tunnel with inspection. Completed requests stay in
 * memory, with each body cut to `HAR_BODY_LIMIT_BYTES` and at most `HAR_MAX_ENTRIES` entries, and
 * `artifacts` or close writes them as a HAR 1.2 file to the daemon output the capture reserved, and then
 * publishes it as a download.
 *
 * One instance carries one destination tunnel, so the Metro route rides this tunnel: the default
 * selectors include `localhost:8081`.
 *
 * The SDK logs tunnel failures only to the console, so the capture counts the typed ones itself
 * and reads the tunnel's last typed dial failure on demand.
 */

/** Generic public-TLD wildcards, measured acceptable by Limrun's selector validation. */
const DEFAULT_LIMRUN_HAR_SELECTORS = Object.freeze([
  '*.com',
  '*.org',
  '*.app',
  '*.net',
  '*.io',
  '*.dev',
  'localhost:8081',
] as const);

const HAR_BODY_LIMIT_BYTES = 64 * 1024;
const HAR_MAX_ENTRIES = 500;
const TUNNEL_STATUS_BUDGET_MS = 2_000;

export type LimrunHarTunnelClient = Readonly<{
  startTunnel(options: {
    selectors: string[];
    inspection?: { enabled?: boolean; captureBodies?: boolean; maxBodyBytes?: number };
    onInspectionEvent?: (event: DestinationTunnelInspectionEvent) => void;
    onInspectionError?: (error: Error) => void;
  }): Promise<DestinationTcpTunnel>;
  getTunnelStatus?(): Promise<
    Readonly<{ lastDialFailure?: Readonly<{ tunnelId: string; reason: string }> }>
  >;
}>;

/**
 * - `request-failed`: the tunnel could not complete a request; its HAR entry has status 0.
 * - `inspection-error`: the tunnel could not inspect a connection, usually a pinned certificate.
 * - `inspection-gap`, `inspection-stream-error`: the HAR misses requests.
 */
export type LimrunNetworkFailureKind =
  | 'request-failed'
  | 'inspection-error'
  | 'inspection-gap'
  | 'inspection-stream-error';

export type LimrunNetworkFailures = Readonly<{
  count: number;
  last?: Readonly<{ kind: LimrunNetworkFailureKind; host?: string; port?: number }>;
  /** The tunnel's most recent dial failure reason, such as `dns_not_found`. */
  lastDialFailure?: string;
  /** How many of the oldest entries left the HAR to keep it under `HAR_MAX_ENTRIES`. */
  truncated: number;
}>;

export type LimrunHarCapture = Readonly<{
  /** The requests as they were captured. They may hold credentials. */
  entries(): readonly DestinationTunnelHAREntry[];
  /**
   * The same requests, redacted for the HAR file. Each is redacted when it arrives, so a teardown does not
   * spend its budget on a full capture.
   */
  harEntries(): readonly DestinationTunnelHAREntry[];
  failures(): Promise<LimrunNetworkFailures>;
  close(): void;
}>;

export type LimrunHarCaptureResult =
  | Readonly<{ ok: true; capture: LimrunHarCapture }>
  | Readonly<{ ok: false; reason: 'tunnel-in-use' | 'tunnel-start-failed'; message: string }>;

/** Opens the instance's destination tunnel with inspection. Bodies are captured. */
export async function startLimrunHarCapture(
  client: LimrunHarTunnelClient,
  hosts: readonly string[] | undefined,
): Promise<LimrunHarCaptureResult> {
  const entries: DestinationTunnelHAREntry[] = [];
  const harEntries: DestinationTunnelHAREntry[] = [];
  let failures: { count: number; last?: LimrunNetworkFailures['last'] } = { count: 0 };
  let truncated = 0;
  const fail = (kind: LimrunNetworkFailureKind, host?: unknown, port?: unknown): void => {
    failures = {
      count: failures.count + 1,
      last: {
        kind,
        ...(typeof host === 'string' ? { host } : {}),
        ...(typeof port === 'number' ? { port } : {}),
      },
    };
  };
  const assembler = new DestinationTunnelHARAssembler(HAR_BODY_LIMIT_BYTES);
  let closed = false;
  try {
    const selectors = [...(hosts ?? DEFAULT_LIMRUN_HAR_SELECTORS)];
    validateDestinationTunnelSelectors(selectors);
    const tunnel = await client.startTunnel({
      selectors,
      inspection: { enabled: true, captureBodies: true, maxBodyBytes: HAR_BODY_LIMIT_BYTES },
      onInspectionEvent: (event) => {
        if (closed) return;
        const entry = assembler.add(event);
        if (entry) {
          harEntries.push(redactLimrunEntry(entry));
          entries.push(entry);
        }
        if (entries.length > HAR_MAX_ENTRIES) {
          entries.shift();
          harEntries.shift();
          truncated += 1;
        }
        if (event.type === 'complete' && event.data._limrun.error) {
          const url = URL.parse(event.data.request.url);
          fail('request-failed', url?.hostname, defaultPort(url));
        } else if (event.type === 'inspection_error') {
          fail('inspection-error', event.data.host, event.data.port);
        } else if (event.type === 'gap') {
          fail('inspection-gap');
        }
      },
      onInspectionError: () => fail('inspection-stream-error'),
    });
    return {
      ok: true,
      capture: {
        entries: () => [...entries],
        harEntries: () => [...harEntries],
        failures: async () => {
          const lastDialFailure = closed ? undefined : await readLastDialFailure(client, tunnel);
          return { ...failures, ...(lastDialFailure ? { lastDialFailure } : {}), truncated };
        },
        close: () => {
          closed = true;
          tunnel.close();
        },
      },
    };
  } catch (error) {
    return { ok: false, reason: limrunTunnelStartFailure(error), message: errorMessage(error) };
  }
}

/** Classifies why the SDK refused to open a destination tunnel. */
export function limrunTunnelStartFailure(error: unknown): 'tunnel-in-use' | 'tunnel-start-failed' {
  return error instanceof DestinationTunnelSessionError && error.code === 'already_active'
    ? 'tunnel-in-use'
    : 'tunnel-start-failed';
}

/** Writes the redacted entries as a HAR 1.2 file that only the daemon's user can read. */
async function writeLimrunHar(
  harPath: string,
  entries: readonly DestinationTunnelHAREntry[],
): Promise<void> {
  const har = {
    log: { version: '1.2', creator: { name: 'agent-device', version: '1' }, entries },
  };
  await fs.promises.writeFile(harPath, `${JSON.stringify(har)}\n`, { mode: 0o600 });
}

function redactLimrunEntry(entry: DestinationTunnelHAREntry): DestinationTunnelHAREntry {
  const { requestBodyEncoding, requestBodyTruncated, responseBodyTruncated } = entry._limrun;
  const redacted = redactHarEntry(
    entry,
    {
      request: { truncated: requestBodyTruncated, base64: requestBodyEncoding === 'base64' },
      response: {
        truncated: responseBodyTruncated,
        base64: entry.response.content.encoding === 'base64',
      },
    },
    HAR_BODY_LIMIT_BYTES,
  );
  // The size that stands in for a base64 body is plain text.
  delete redacted._limrun.requestBodyEncoding;
  return redacted;
}

/** The status read takes no signal, so a slow read is abandoned after the budget. */
async function readLastDialFailure(
  client: LimrunHarTunnelClient,
  tunnel: DestinationTcpTunnel,
): Promise<string | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const status = await Promise.race([
    client.getTunnelStatus?.().catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), TUNNEL_STATUS_BUDGET_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const failure = status?.lastDialFailure;
  return failure?.tunnelId === tunnel.tunnelId ? failure.reason : undefined;
}

function defaultPort(url: URL | null): number | undefined {
  if (!url) return undefined;
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : url.protocol === 'http:' ? 80 : undefined;
}

/**
 * - `har-expired`: the HAR was written, but its download id ended: it was downloaded, newer snapshots or
 *   the lease's end retired it, or the daemon's retention passed.
 */
export type LimrunNetworkUnavailableReason =
  | 'outputs-unavailable'
  | 'tunnel-in-use'
  | 'tunnel-start-failed'
  | 'har-write-failed'
  | 'har-expired';

/** What one lease's capture came to once it was written or refused. */
export type SettledNetworkCapture = (
  | Readonly<{
      phase: 'written';
      /** The published HAR: its host path and the daemon artifact id a remote or proxy client downloads it by. */
      output: CommittedOutput;
      failures: LimrunNetworkFailures;
    }>
  | Readonly<{
      phase: 'unavailable';
      reason: LimrunNetworkUnavailableReason;
      message?: string;
    }>
) &
  Readonly<{ closeFailure?: string }>;

/** What one lease has in capture terms: what it is capturing now, or what its capture came to. */
export type NetworkCapture =
  | SettledNetworkCapture
  | Readonly<{ phase: 'capturing'; output: OutputReservation; capture: LimrunHarCapture }>;

/** Names no lease: an inventory shows it, and a lease id is a credential. */
export const LIMRUN_HAR_FILE_NAME = 'network.har';

/**
 * How long a teardown gives the last HAR. A write that misses it publishes nothing later, because its
 * reservation is discarded.
 */
export const FINAL_HAR_BUDGET_MS = 8_000;

type LiveCapture = Extract<NetworkCapture, { phase: 'capturing' }>;

/**
 * One capture's writes, which share one reserved destination and so run one at a time. `final` is set when
 * a teardown takes the capture: reads that still wait for their turn are dropped, and every read that has not
 * answered yet answers with the final record, whose id stays downloadable after the lease.
 */
type CaptureWrites = { last: Promise<unknown>; final?: Promise<SettledNetworkCapture> };
const captureWrites = new WeakMap<LimrunHarCapture, CaptureWrites>();

function writesOf({ capture }: LiveCapture): CaptureWrites {
  const writes = captureWrites.get(capture) ?? { last: Promise.resolve() };
  captureWrites.set(capture, writes);
  return writes;
}

/**
 * Writes a live capture's HAR for an `artifacts` read and leaves the capture running. Answers nothing while
 * the lease is ending and its teardown has not taken the capture yet. A settled capture is its own record.
 */
export async function snapshotCapture(
  capture: NetworkCapture,
): Promise<SettledNetworkCapture | undefined> {
  if (capture.phase !== 'capturing') return capture;
  const writes = writesOf(capture);
  const snapshot = writes.last.then(async () =>
    writes.final === undefined && capture.output.live()
      ? await writeHar(capture, async () => await capture.output.commit())
      : undefined,
  );
  writes.last = snapshot.catch(() => undefined);
  const record = await snapshot;
  if (writes.final !== undefined) return await writes.final;
  return capture.output.live() ? record : undefined;
}

/** Writes a capture's last HAR and delivers it. Only the teardown that owns the capture calls this. */
export async function finalizeCapture(capture: NetworkCapture): Promise<SettledNetworkCapture> {
  if (capture.phase !== 'capturing') return capture;
  const writes = writesOf(capture);
  return await (writes.final ??= deliverFinalHar(capture, writes.last));
}

async function deliverFinalHar(
  capture: LiveCapture,
  lastSnapshot: Promise<unknown>,
): Promise<SettledNetworkCapture> {
  const delivered = await awaitLimrunWithinBudget(
    lastSnapshot.then(
      async () => await writeHar(capture, async () => await capture.output.deliver()),
    ),
    FINAL_HAR_BUDGET_MS,
  );
  if (delivered.ok && delivered.value.phase === 'written') return delivered.value;
  await capture.output.discard().catch(() => undefined);
  if (delivered.ok) return delivered.value;
  if ('rejected' in delivered) throw delivered.error;
  return {
    phase: 'unavailable',
    reason: 'har-write-failed',
    message: `the HAR was not written within ${FINAL_HAR_BUDGET_MS / 1_000} seconds`,
  };
}

async function writeHar(
  { capture, output }: LiveCapture,
  publish: () => Promise<CommittedOutput>,
): Promise<SettledNetworkCapture> {
  const failures = await capture.failures();
  try {
    await writeLimrunHar(output.sink.destination, capture.harEntries());
    return { phase: 'written', output: await publish(), failures };
  } catch (error) {
    await fs.promises.rm(output.sink.destination, { force: true }).catch(() => undefined);
    return { phase: 'unavailable', reason: 'har-write-failed', message: errorMessage(error) };
  }
}

const NETWORK_ARTIFACT_NAME = 'Network traffic (HAR on the daemon host)';

/** What `artifacts` answers for one lease's capture record. */
export function networkArtifacts(capture: SettledNetworkCapture): CloudArtifactsResult {
  const artifacts = captureRecordArtifacts(capture);
  if (capture.closeFailure === undefined) return artifacts;
  return {
    ...artifacts,
    message: [artifacts.message, `Capture close failed: ${capture.closeFailure}`]
      .filter((message) => message !== undefined)
      .join('; '),
  };
}

function captureRecordArtifacts(capture: SettledNetworkCapture): CloudArtifactsResult {
  if (capture.phase === 'unavailable') return unavailableArtifacts(capture.reason, capture.message);
  if (!capture.output.available()) {
    return unavailableArtifacts(
      'har-expired',
      'the HAR was downloaded, replaced by newer snapshots, or passed its retention',
    );
  }
  const { count, last, lastDialFailure, truncated } = capture.failures;
  const summary = [
    `Network capture failures: ${count}`,
    ...(last
      ? [`last ${last.kind}${last.host ? ` ${last.host}${last.port ? `:${last.port}` : ''}` : ''}`]
      : []),
    ...(lastDialFailure ? [`last dial failure ${lastDialFailure}`] : []),
    ...(truncated > 0 ? [`${truncated} oldest requests left the HAR`] : []),
  ].join('; ');
  return {
    provider: LIMRUN_PROVIDER,
    status: 'ready',
    ...(count > 0 || lastDialFailure || truncated > 0 ? { message: summary } : {}),
    cloudArtifacts: [
      {
        provider: LIMRUN_PROVIDER,
        kind: 'network',
        name: NETWORK_ARTIFACT_NAME,
        url: capture.output.path,
        artifactId: capture.output.artifactId,
        extension: 'har',
        contentType: 'application/json',
        availability: 'ready',
        metadata: { failures: capture.failures },
      },
    ],
  };
}

function unavailableArtifacts(
  reason: LimrunNetworkUnavailableReason,
  message: string | undefined,
): CloudArtifactsResult {
  return {
    provider: LIMRUN_PROVIDER,
    status: 'unavailable',
    message: `Network capture unavailable (${reason})${message ? `: ${message}` : ''}`,
    cloudArtifacts: [
      {
        provider: LIMRUN_PROVIDER,
        kind: 'network',
        name: NETWORK_ARTIFACT_NAME,
        availability: 'unavailable',
        metadata: { reason },
      },
    ],
  };
}
