import {
  parseConnectionDeviceKey,
  type RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { isInactiveLeaseError, LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import {
  AppError,
  KNOWN_APP_ERROR_CODES,
  type KnownAppErrorCode,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { LeaseLedger } from './connection-lease-transaction.ts';

/** The cap of one hosted lease release, so a rollback never waits on an unreachable front. */
export const HOSTED_LEASE_RELEASE_TIMEOUT_MS = 5_000;

export function restoresBookedDeviceOnly(command: string): boolean {
  return command === 'build';
}

const HOSTED_LEASE_REASONS = {
  // The hosted lease reply named no recognized device, or a device on another target than the connection.
  grantRefused: { reason: 'hosted_lease_grant_refused' },
} as const satisfies ReasonTable<'leases'>;

const RELEASE_FAILURE_REASONS: ReadonlySet<string> = new Set(
  [LEASE_REASONS, HOSTED_LEASE_REASONS].flatMap((table) =>
    Object.values(table).map(({ reason }) => reason),
  ),
);

/**
 * The parts of a hosted release failure that are safe to report: a known error code, or
 * `COMMAND_FAILED` for any other, a lease reason or one of `reasons`, and the HTTP status. A front
 * can echo a credential in any text it sends, a code-shaped code or reason too, so nothing else is
 * kept.
 */
export function recognizedReleaseFailure(
  error: unknown,
  reasons: ReadonlySet<string> = new Set(),
): { code?: KnownAppErrorCode; reason?: string; status?: number } {
  if (!(error instanceof AppError)) return {};
  const { reason, status } = error.details ?? {};
  const recognized =
    typeof reason === 'string' &&
    (RELEASE_FAILURE_REASONS.has(reason) || reasons.has(reason) || isInactiveLeaseError(error));
  return {
    code: (KNOWN_APP_ERROR_CODES as readonly string[]).includes(error.code)
      ? (error.code as KnownAppErrorCode)
      : 'COMMAND_FAILED',
    ...(recognized ? { reason } : {}),
    ...(typeof status === 'number' ? { status } : {}),
  };
}

/** The refused grant a failed rollback leaves to the caller's cleanup, by the failure it raised. */
const refusedGrants = new WeakMap<object, RemoteConnectionState>();

/**
 * The grant a hosted lease refusal could not confirm released: its id and scope, for the cleanup
 * that follows. Undefined when nothing was granted to this call or its release was confirmed.
 */
export function refusedGrantOf(error: unknown): RemoteConnectionState | undefined {
  return typeof error === 'object' && error !== null ? refusedGrants.get(error) : undefined;
}

/**
 * Checks the device a hosted lease reply names, before it merges with the connection's metadata:
 * a recognized `<platform>:<target>:<id>` key on the bound target. A saved key never stands in for
 * one the reply left out. A device on another target, or
 * none, is one that no command of this connection can rely on, so acquisition stops before any
 * runtime preparation or persistence. A grant this call owns is released here, best effort and
 * within the release cap; one whose release fails is handed to the caller by {@link refusedGrantOf}.
 * The heartbeat TTL ends it otherwise.
 */
export async function refuseOffTargetGrant(options: {
  state: RemoteConnectionState;
  /** The key the reply named, or for an admission-only reuse, the key verified when it was saved. */
  deviceKey: string | undefined;
  /** The connection state with the grant merged in, carrying the scope a release needs. */
  granted: () => RemoteConnectionState;
  leaseId: string;
  leaseLedger: LeaseLedger;
}): Promise<void> {
  const { state, deviceKey, leaseLedger } = options;
  if (!state.cloudSession) return;
  // A plugin's logical lease names no device: the plugin daemon serves only the booked device,
  // whose assignment connect read from the booking and every renewal must match.
  if (deviceKey === undefined && state.cloudSession.transport === 'plugin') return;
  const bound = state.target ?? 'mobile';
  const device = parseConnectionDeviceKey(deviceKey);
  if (device?.target === bound) return;
  const failure = new AppError(
    'COMMAND_FAILED',
    device
      ? `The hosted lease granted a ${device.target} device, but this connection is bound to ${bound}.`
      : 'The hosted lease named no recognized device.',
    {
      reason: HOSTED_LEASE_REASONS.grantRefused.reason,
      target: bound,
      ...(device ? { granted: device.target } : {}),
    },
  );
  let outcome: { released: boolean; absent?: boolean } | undefined;
  try {
    outcome = await leaseLedger.end(options.leaseId, failure);
  } catch (error) {
    refusedGrants.set(error as object, options.granted());
    throw error;
  }
  // A release the front answered without confirming the end leaves the grant to the cleanup too.
  if (outcome && !outcome.released && !outcome.absent)
    refusedGrants.set(failure, options.granted());
  throw failure;
}

/** Caps each lease release of a hosted connection; any signal the caller passes still applies. */
export function withHostedLeaseReleaseCap(
  client: AgentDeviceClient,
  state: RemoteConnectionState,
): AgentDeviceClient {
  if (!state.cloudSession) return client;
  return {
    ...client,
    leases: {
      ...client.leases,
      release: (options) => {
        const cap = releaseTimeout(HOSTED_LEASE_RELEASE_TIMEOUT_MS);
        const signal = options?.signal ? AbortSignal.any([options.signal, cap]) : cap;
        return client.leases.release({ ...options, signal });
      },
    },
  };
}

/** On the process timers, so the cap never keeps the process alive. */
function releaseTimeout(timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('lease release timed out', 'TimeoutError')),
    timeoutMs,
  );
  timer.unref?.();
  return controller.signal;
}
