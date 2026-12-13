import { REQUEST_TIMEOUT_BUDGET_MARGIN_MS } from '@agent-device/command-registry/timeout-policy';
import { sleep } from '@agent-device/host-kit/retry';
import type { RemoteSendBudget } from './daemon-client-remote-resend-port.ts';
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

/** Keep half the result margin for the reply, even when admission delays the write. */
function remoteDeadlines(timeoutMs: number, existingDeadline?: number) {
  const now = performance.now();
  const deadline = existingDeadline ?? now + timeoutMs;
  const sendBy = deadline - timeoutMs + Math.min(REQUEST_TIMEOUT_BUDGET_MARGIN_MS, timeoutMs) / 2;
  const budgetMs = Math.max(0, Math.min(REMOTE_HEALTH_RECOVERY_MS, sendBy - now));
  return { deadline, sendBy, budgetMs, healthDeadline: now + budgetMs };
}

/** The first probe and all retries share a deadline with the command they admit. */
export async function checkRemoteDaemonHealth(params: {
  daemonBaseUrl: string | undefined;
  timeoutMs: number | undefined;
  signal: AbortSignal | undefined;
  probe: (probeTimeoutMs: number | undefined) => Promise<RemoteDaemonHealth>;
  /** A checked RPC that never connected counts as the first probe on its existing deadline. */
  failedConnect?: { timedOut: boolean; deadline: number | undefined };
}): Promise<{ health: RemoteDaemonHealth; sendBudget?: RemoteSendBudget }> {
  const { daemonBaseUrl, timeoutMs, signal, failedConnect } = params;
  const limits =
    timeoutMs === undefined ? undefined : remoteDeadlines(timeoutMs, failedConnect?.deadline);
  let attempts = 1;
  let health: RemoteDaemonHealth = failedConnect
    ? { reachable: false, ...(failedConnect.timedOut ? { timedOut: true } : {}) }
    : await params.probe(limits?.budgetMs);
  while (!health.reachable && limits && isTransientHealthFailure(health) && !signal?.aborted) {
    const remainingMs = limits.healthDeadline - performance.now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(REMOTE_HEALTH_REPROBE_INTERVAL_MS, Math.ceil(remainingMs)), signal);
    const probeMs = limits.healthDeadline - performance.now();
    if (probeMs <= 0 || signal?.aborted) break;
    attempts += 1;
    health = await params.probe(probeMs);
  }
  const expired = limits && performance.now() >= limits.healthDeadline;
  if (!health.reachable || expired) {
    throw remoteDaemonUnavailableError({
      daemonBaseUrl,
      attempts,
      healthRecoveryBudgetMs: expired ? limits.budgetMs : undefined,
      hint: REMOTE_DAEMON_UNREACHABLE_HINT,
    });
  }
  if (!limits) return { health };
  return {
    health,
    sendBudget: {
      deadline: limits.deadline,
      sendBy: limits.sendBy,
      unavailable: () =>
        remoteDaemonUnavailableError({
          daemonBaseUrl: failedConnect ? undefined : daemonBaseUrl,
          attempts,
        }),
    },
  };
}
