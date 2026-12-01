import { expect, test, vi } from 'vitest';
import type { FinishOutcome } from '@agent-device/contracts/durable-resource';
import type { AppLogCompletion } from '@agent-device/contracts/app-log-runtime';
import { createAppLogLiveHandleFromFinish } from './app-log-live-handle.ts';

const completion: AppLogCompletion = {
  backend: 'android',
  outputPath: '/tmp/app.log',
  completedAt: 2,
};

test('a finish whose cleanup is pending is asked again, and a settled one answers its receipt', async () => {
  const pending = {
    status: 'cleanup-pending',
    reason: 'transport-failed',
    message: 'log stream still open',
  } as const;
  const finish = vi
    .fn<() => Promise<FinishOutcome<AppLogCompletion>>>()
    .mockResolvedValueOnce(pending)
    .mockResolvedValueOnce(pending)
    .mockResolvedValue({
      status: 'completed',
      result: completion,
      cleanup: { status: 'cleaned' },
    });
  const handle = createAppLogLiveHandleFromFinish({
    inspect: () => ({ backend: 'android', state: 'active', startedAt: 1 }),
    finish,
  });

  await expect(handle.finish()).resolves.toMatchObject({ status: 'cleanup-pending' });
  // Forced cleanup asks the finish transaction too, and answers its pending result as pending.
  await expect(handle.forceCleanup()).resolves.toEqual({
    status: 'cleanup-pending',
    reason: 'transport-failed',
    message: 'log stream still open',
  });
  await expect(handle.finish()).resolves.toMatchObject({ status: 'completed' });
  await expect(handle.forceCleanup()).resolves.toEqual({ status: 'cleaned' });
  expect(finish).toHaveBeenCalledTimes(4);
});
