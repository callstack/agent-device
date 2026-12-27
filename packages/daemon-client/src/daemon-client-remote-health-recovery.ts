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
  return !health.reachable && (health.timedOut === true || health.statusCode !== undefined);
}

async function waitForNextProbe(deadline: number, signal?: AbortSignal): Promise<number> {
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0 || signal?.aborted) return 0;
  await sleep(Math.min(REMOTE_HEALTH_REPROBE_INTERVAL_MS, Math.ceil(remainingMs)), signal);
  return signal?.aborted ? 0 : deadline - performance.now();
}

/** The first probe and all retries share a deadline with the command they admit. */
export async function checkRemoteDaemonHealth(params: {
  daemonBaseUrl: string | undefined;
  budget?: RemoteSendBudget;
  signal: AbortSignal | undefined;
  probe: (probeTimeoutMs: number | undefined) => Promise<RemoteDaemonHealth>;
  /** A checked RPC that never connected counts as the first probe on its existing deadline. */
  failedConnect?: RemoteDaemonHealth;
}): Promise<RemoteDaemonHealth> {
  const { daemonBaseUrl, budget, signal } = params;
  const started = performance.now();
  const budgetMs =
    budget && Math.max(0, Math.min(REMOTE_HEALTH_RECOVERY_MS, budget.sendBy - started));
  const healthDeadline = started + (budgetMs ?? 0);
  let attempts = 1;
  let health = params.failedConnect ?? (await params.probe(budgetMs));
  while (budget && isTransientHealthFailure(health)) {
    const probeMs = await waitForNextProbe(healthDeadline, signal);
    if (probeMs <= 0) break;
    attempts += 1;
    health = await params.probe(probeMs);
  }
  const expired = budget && performance.now() >= healthDeadline;
  if (!health.reachable || expired) {
    throw remoteDaemonUnavailableError({
      daemonBaseUrl,
      attempts,
      healthRecoveryBudgetMs: expired ? budgetMs : undefined,
      hint: REMOTE_DAEMON_UNREACHABLE_HINT,
    });
  }
  if (budget) budget.attempts = attempts;
  return health;
}
