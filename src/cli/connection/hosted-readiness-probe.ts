import { type CloudPlatform } from '@agent-device/contracts/hosted-attachment';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { AppError } from '@agent-device/kernel/errors';
import { sleep } from '@agent-device/host-kit/retry';
import { TEXT_SIZE_CATEGORIES } from '@agent-device/contracts/settings-catalog';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import type {
  AgentDeviceDevice,
  AgentDeviceRequestOverrides,
  AgentDeviceSelectionOptions,
} from '@agent-device/contracts/client';
import {
  HOSTED_READINESS_REASONS,
  type ConnectBudget,
  type ProbedTarget,
} from './hosted-readiness.ts';

/**
 * One read may take as long as the slow first reads measured on hosted iOS (about 9 s), within
 * the remaining budget; a read that outlives it is retried.
 */
const PROBE_ATTEMPT_TIMEOUT_MS = 15_000;
const PROBE_BACKOFF_MIN_MS = 250;
const PROBE_BACKOFF_MAX_MS = 2_000;

/** Typed transport failures that a later attempt can survive. */
const TRANSIENT_TRANSPORT_REASONS = new Set([
  'request_canceled',
  'remote_daemon_unavailable',
  'daemon_transport_failure',
  'daemon_transport_timeout',
  'daemon_endpoint_unavailable',
  'daemon_response_read_failure',
]);
const NOT_READY_CODES = new Set(['DEVICE_NOT_FOUND', 'DEVICE_IN_USE']);
const UNSUPPORTED_CODES = new Set([
  'UNSUPPORTED_OPERATION',
  'UNSUPPORTED_PLATFORM',
  'NOT_IMPLEMENTED',
]);

export type ProbeClient = Pick<AgentDeviceClient, 'devices' | 'settings' | 'capture'>;

/** The request scope the next command uses: route, lease, target, and a private session address. */
export type ProbeScope = Pick<AgentDeviceSelectionOptions, 'target'> &
  Pick<
    AgentDeviceRequestOverrides,
    | 'session'
    | 'daemonBaseUrl'
    | 'daemonAuthToken'
    | 'daemonTransport'
    | 'tenant'
    | 'runId'
    | 'leaseId'
    | 'leaseBackend'
    | 'leaseProvider'
    | 'clientId'
    | 'deviceKey'
  >;

class NotReady extends Error {}

/**
 * Reads the assigned guest once: `settings text-size` without a value, or an unrecorded snapshot when
 * the bound provider refuses that read as unsupported. A lease names its device. Without a
 * lease, the hosted daemon must show exactly one booted virtual device on the platform, and it
 * must be the expected one when connect already committed a device.
 */
export async function observeHostedGuest(
  client: ProbeClient,
  options: {
    platform: CloudPlatform;
    scope: ProbeScope;
    budget: ConnectBudget;
  } & ({ leasedId: string | undefined } | { expectedId: string | undefined }),
): Promise<ProbedTarget> {
  const { platform, scope, budget } = options;
  const listed =
    'leasedId' in options
      ? undefined
      : await retryProbe(budget, (signal) =>
          resolveSingleTarget(client, platform, scope, signal, options.expectedId),
        );
  const id = 'leasedId' in options ? options.leasedId : listed?.id;
  const target = { ...scope, platform, ...selector(platform, id) };
  // The first read the bound provider supports answers. A provider refuses one it does not declare
  // with a typed unsupported code before it touches the device, so the next read is tried then.
  const reads = readinessReads(client, target);
  for (const [index, read] of reads.entries()) {
    try {
      await retryProbe(budget, read);
      break;
    } catch (error) {
      if (index === reads.length - 1 || !isProbeUnsupported(error)) throw error;
    }
  }
  return Object.freeze({
    platform,
    ...(id ? { id } : {}),
    ...(listed?.model || listed?.name ? { name: listed.model || listed.name } : {}),
    ...(listed?.osVersion ? { osVersion: listed.osVersion } : {}),
  });
}

type ReadTarget = ProbeScope & { platform: CloudPlatform; udid?: string; serial?: string };

/**
 * The readiness reads, in order: the OS text-size setting, then an accessibility snapshot that is
 * not recorded. Neither launches an app, changes a setting, or installs a runner.
 */
function readinessReads(
  client: ProbeClient,
  target: ReadTarget,
): Array<(signal: AbortSignal) => Promise<void>> {
  const snapshot = async (signal: AbortSignal) => {
    const reply = await client.capture.snapshot({ ...target, noRecord: true, signal });
    assertSnapshotReply(reply);
  };
  if (target.platform === 'harmonyos') return [snapshot];
  const textSize = async (signal: AbortSignal) => {
    const reply = await client.settings.update({ ...target, setting: 'text-size', signal });
    assertTextSizeReply(reply);
  };
  return [textSize, snapshot];
}

function isProbeUnsupported(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === HOSTED_READINESS_REASONS.probeUnsupported.reason
  );
}

function assertSnapshotReply(reply: unknown): void {
  const nodes =
    reply && typeof reply === 'object' ? (reply as { nodes?: unknown }).nodes : undefined;
  if (Array.isArray(nodes) && nodes.length > 0) return;
  throw invalidReadinessReply();
}

function selector(platform: CloudPlatform, id: string | undefined) {
  if (!id) return {};
  return platform === 'ios' ? { udid: id } : { serial: id };
}

async function resolveSingleTarget(
  client: ProbeClient,
  platform: CloudPlatform,
  scope: ProbeScope,
  signal: AbortSignal,
  expectedId: string | undefined,
): Promise<Pick<AgentDeviceDevice, 'id' | 'name' | 'model' | 'osVersion'>> {
  const devices = await client.devices.list({ ...scope, platform, signal });
  const foreign = devices.filter(
    (device) => device.platform !== platform || device.kind === 'device',
  );
  const candidates = devices.filter((device) => !foreign.includes(device));
  const booted = candidates.filter((device) => device.booted === true);
  const onlyDevice = booted.length === 1 ? booted[0] : undefined;
  const only = onlyDevice?.id;
  if (onlyDevice && (expectedId === undefined || only === expectedId)) return onlyDevice;
  if (only !== undefined || booted.length > 1 || (candidates.length === 0 && foreign.length > 0)) {
    throw new AppError(
      'COMMAND_FAILED',
      'The hosted daemon shows no single booted device for this allocation.',
      {
        reason: HOSTED_READINESS_REASONS.targetMismatch.reason,
        stage: 'probe',
        bootedCount: booted.length,
        foreignCount: foreign.length,
      },
    );
  }
  throw new NotReady('The allocated device has not booted yet.');
}

function assertTextSizeReply(reply: unknown): void {
  const data = reply && typeof reply === 'object' ? (reply as Record<string, unknown>) : undefined;
  if (
    data?.setting === 'text-size' &&
    (TEXT_SIZE_CATEGORIES as readonly unknown[]).includes(data.category) &&
    typeof data.platformValue === 'string' &&
    data.platformValue.trim() !== ''
  ) {
    return;
  }
  throw invalidReadinessReply();
}

function invalidReadinessReply(): AppError {
  return new AppError('COMMAND_FAILED', 'The hosted daemon returned an invalid readiness reply.', {
    reason: HOSTED_READINESS_REASONS.probeInvalidReply.reason,
    stage: 'probe',
  });
}

type ProbeVerdict = 'retry' | AppError;

function classifyProbeFailure(error: unknown): ProbeVerdict {
  if (error instanceof NotReady) return 'retry';
  if (!(error instanceof AppError)) throw error;
  const reason = error.details?.reason;
  if (reason === HOSTED_READINESS_REASONS.probeInvalidReply.reason) return error;
  if (reason === HOSTED_READINESS_REASONS.targetMismatch.reason) return error;
  if (typeof reason === 'string' && TRANSIENT_TRANSPORT_REASONS.has(reason)) return 'retry';
  if (error.details?.retriable === true || NOT_READY_CODES.has(error.code)) return 'retry';
  if (UNSUPPORTED_CODES.has(error.code)) {
    return new AppError(
      'COMMAND_FAILED',
      'The hosted daemon cannot answer the readiness check for this platform.',
      {
        reason: HOSTED_READINESS_REASONS.probeUnsupported.reason,
        stage: 'probe',
        causeCode: error.code,
      },
      error,
    );
  }
  error.details = { ...error.details, stage: 'probe' };
  return error;
}

async function retryProbe<T>(
  budget: ConnectBudget,
  attempt: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  let backoff = PROBE_BACKOFF_MIN_MS;
  let lastError: unknown;
  for (;;) {
    budget.assertOpen('probe');
    try {
      const timeoutMs = Math.min(PROBE_ATTEMPT_TIMEOUT_MS, Math.max(1, budget.remainingMs()));
      const signal = AbortSignal.any([budget.signal, AbortSignal.timeout(timeoutMs)]);
      return await awaitWithSignal(attempt(signal), budget.signal);
    } catch (error) {
      lastError = error;
      const stop = budget.stopError('probe', error);
      if (stop) throw stop;
      const verdict = classifyProbeFailure(error);
      if (verdict !== 'retry') throw verdict;
    }
    await sleep(Math.min(backoff, budget.remainingMs()), budget.signal).catch(() => undefined);
    backoff = Math.min(backoff * 2, PROBE_BACKOFF_MAX_MS);
    const stop = budget.stopError('probe', lastError);
    if (stop) throw stop;
  }
}
