import { expect, test, vi } from 'vitest';
import { createLiveTestHostEnvironment } from '@agent-device/test-kit';
import { simulatorAddressFor } from './core/simctl.ts';
import { simulatorDevice } from './snapshot-source/lifecycle.fixtures.ts';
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

test('a point read never starts a fresh bridge or turns a missing session into a null hit', async () => {
  const source = createSimulatorSnapshotSource(createLiveTestHostEnvironment());
  const request = {
    simulator: simulatorAddressFor(simulatorDevice),
    pid: 7,
    generation: 'g',
    point: { x: 1, y: 1 },
  };
  await expect(source.hitTest!(request)).rejects.toMatchObject({
    failureCode: 'hit-test-target-mismatch',
  });
  await source.close();
  await expect(source.hitTest!(request)).rejects.toMatchObject({ failureCode: 'source-closed' });
  expect(createImplementation).not.toHaveBeenCalled();
});
