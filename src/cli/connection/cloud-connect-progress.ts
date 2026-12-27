import { writeStderrBestEffort } from '@agent-device/host-kit/stderr';
import type { ConnectBudget } from './hosted-readiness.ts';

const PROGRESS_INTERVAL_MS = 5_000;

export type CloudAllocationProgress =
  | { kind: 'allocating'; deadlineAt?: string }
  | { kind: 'settled' };

/** One progress line on stderr. Stdout keeps the single command result. */
export function writeConnectProgress(
  stage: 'checking device' | 'waiting for lease' | 'waiting on rate limit',
  budget?: ConnectBudget,
): void {
  const elapsed = budget ? `, ${Math.floor(budget.elapsedMs() / 1_000)}s elapsed` : '';
  writeStderrBestEffort(`connect cloud: ${stage}${elapsed}\n`);
}

export type CloudConnectProgress = {
  /** Drops the pending line and read while no allocation exists. */
  pause(): void;
  /** Restarts a paused poll. A running poll keeps its schedule; a settled or stopped poll stays stopped. */
  resume(): void;
  stop(): void;
};

export function startCloudConnectProgress(
  budget: ConnectBudget,
  readProgress: (signal: AbortSignal) => Promise<CloudAllocationProgress | undefined>,
): CloudConnectProgress {
  let controller = new AbortController();
  // Set when the allocation settles or the caller stops; a resume never undoes it.
  let stopped = false;
  let timer = schedule();

  function schedule() {
    if (budget.remainingMs() <= PROGRESS_INTERVAL_MS) return undefined;
    const next = setTimeout(() => void tick(), PROGRESS_INTERVAL_MS);
    next.unref();
    return next;
  }

  async function tick() {
    const { signal } = controller;
    const progress = await readProgress(signal).catch(() => undefined);
    if (signal.aborted) return;
    if (progress?.kind === 'settled') {
      stopped = true;
      controller.abort();
      return;
    }
    const elapsedSeconds = Math.floor(budget.elapsedMs() / 1_000);
    const deadlineText = progress?.deadlineAt ? ` (session deadline ${progress.deadlineAt})` : '';
    writeStderrBestEffort(`connect cloud: allocating, ${elapsedSeconds}s elapsed${deadlineText}\n`);
    timer = schedule();
  }

  function pause() {
    clearTimeout(timer);
    controller.abort();
  }

  return {
    pause,
    resume() {
      if (stopped || !controller.signal.aborted) return;
      controller = new AbortController();
      timer = schedule();
    },
    stop() {
      stopped = true;
      pause();
    },
  };
}
