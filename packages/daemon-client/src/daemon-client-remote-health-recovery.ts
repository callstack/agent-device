import { sleep } from '@agent-device/host-kit/retry';
import type { RemoteDaemonHealth } from './daemon-client-transport.ts';
import {
  remoteDaemonUnavailableError,
  REMOTE_DAEMON_UNREACHABLE_HINT,
} from './daemon-lifecycle-errors.ts';

const REMOTE_HEALTH_REPROBE_INTERVAL_MS = 1_000;
const REMOTE_HEALTH_RECOVERY_MS = 5_000;

/**
 * Whether a failed probe may have reached an endpoint that is coming back: it answered with a server
 * error, or it did not answer within the probe's time. A connection that fails outright (refused, no
 * such host) has neither, and is refused at once, so a URL with nothing listening never waits.
 */
function isTransientHealthFailure(health: RemoteDaemonHealth): boolean {
  return health.timedOut === true || health.statusCode !== undefined;
}

/** Charge every probe to the request and reserve at least half of even a short timeout for the RPC. */
export async function checkRemoteDaemonHealth(params: {
  daemonBaseUrl: string | undefined;
  timeoutMs: number | undefined;
  signal: AbortSignal | undefined;
  probe: (probeTimeoutMs: number | undefined) => Promise<RemoteDaemonHealth>;
  /** A checked RPC that never connected counts as the first probe on its existing deadline. */
  failedConnect?: { timedOut: boolean; deadline: number | undefined };
}): Promise<{ health: RemoteDaemonHealth; remainingMs: number | undefined }> {
  const { daemonBaseUrl, timeoutMs, signal, failedConnect } = params;
  const started = performance.now();
  const deadline = failedConnect?.deadline ?? started + (timeoutMs ?? 0);
  const sendReserveMs = (timeoutMs ?? 0) / 2;
  const budgetMs = Math.max(
    0,
    Math.min(REMOTE_HEALTH_RECOVERY_MS, deadline - started - sendReserveMs),
  );
  const healthDeadline = started + budgetMs;
  let attempts = 1;
  let health: RemoteDaemonHealth = failedConnect
    ? { reachable: false, ...(failedConnect.timedOut ? { timedOut: true } : {}) }
    : await params.probe(timeoutMs === undefined ? undefined : budgetMs);
  while (
    !health.reachable &&
    timeoutMs !== undefined &&
    isTransientHealthFailure(health) &&
    !signal?.aborted
  ) {
    const remainingMs = healthDeadline - performance.now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(REMOTE_HEALTH_REPROBE_INTERVAL_MS, remainingMs), signal);
    const probeMs = healthDeadline - performance.now();
    if (probeMs <= 0 || signal?.aborted) break;
    attempts += 1;
    health = await params.probe(probeMs);
  }
  const now = performance.now();
  const expired = timeoutMs !== undefined && now >= healthDeadline;
  if (!health.reachable || expired) {
    throw remoteDaemonUnavailableError({
      daemonBaseUrl,
      attempts,
      healthRecoveryBudgetMs: expired ? budgetMs : undefined,
      hint: REMOTE_DAEMON_UNREACHABLE_HINT,
    });
  }
  return { health, remainingMs: timeoutMs === undefined ? undefined : Math.floor(deadline - now) };
}
