import { expect, test, vi } from 'vitest';
import { createLiveTestHostEnvironment } from '@agent-device/test-kit';
import { createSimulatorSnapshotSource } from './snapshot-source-facade.ts';

const createImplementation = vi.hoisted(() => vi.fn());
vi.mock('./snapshot-source/adapter.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./snapshot-source/adapter.ts')>()),
  createSimulatorSnapshotSource: createImplementation,
}));

test('a closed facade refuses a foreground-owner read without loading the bridge source', async () => {
  const source = createSimulatorSnapshotSource(createLiveTestHostEnvironment());
  await source.close();

  await expect(
    source.readForegroundOwner!({
      simulator: { udid: 'simulator-1', simulatorSetPath: undefined } as never,
      runtime: 'iOS 26.2',
    }),
  ).rejects.toMatchObject({ failureCode: 'source-closed' });
  expect(createImplementation).not.toHaveBeenCalled();
});
