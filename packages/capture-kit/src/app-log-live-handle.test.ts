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
  const finish = vi
    .fn<() => Promise<FinishOutcome<AppLogCompletion>>>()
    .mockResolvedValueOnce({
      status: 'cleanup-pending',
      reason: 'transport-failed',
      message: 'log stream still open',
    })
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
  await expect(handle.finish()).resolves.toMatchObject({ status: 'completed' });
  await expect(handle.forceCleanup()).resolves.toEqual({ status: 'cleaned' });
  // Forced cleanup asks the finish transaction again, and confirms what its settled answer carries.
  expect(finish).toHaveBeenCalledTimes(3);
});
