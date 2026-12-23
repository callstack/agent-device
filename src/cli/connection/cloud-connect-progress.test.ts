import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { startCloudConnectProgress } from './cloud-connect-progress.ts';
import { HOSTED_CONNECT_BUDGET_MS, startConnectBudget } from './hosted-readiness.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('a resume after the allocation settled does not poll again', async () => {
  const budget = startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS });
  const readProgress = vi.fn(async () => ({ kind: 'settled' }) as const);
  const progress = startCloudConnectProgress(budget, readProgress);

  await vi.advanceTimersByTimeAsync(5_000);
  expect(readProgress).toHaveBeenCalledTimes(1);

  progress.resume();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(readProgress).toHaveBeenCalledTimes(1);
  progress.stop();
});

test('a resume after a pause polls again', async () => {
  const budget = startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS });
  const readProgress = vi.fn(async () => ({ kind: 'allocating' }) as const);
  const progress = startCloudConnectProgress(budget, readProgress);

  progress.pause();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(readProgress).not.toHaveBeenCalled();

  progress.resume();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(readProgress).toHaveBeenCalledTimes(1);
  progress.stop();
});
