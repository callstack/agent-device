import { beforeEach, expect, test, vi } from 'vitest';

vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    resolveTargetDevice: actual.resolveTargetDevice,
  };
});
vi.mock('../../../../core/snapshot-interactor-capture.ts', async () => {
  const fixture = await import('../../../../__tests__/support/legacy-snapshot-capture-fixture.ts');
  return { captureSnapshotWithInteractor: fixture.captureSnapshotThroughLegacyDispatchFixture };
});

import { resetFindTouchRuntimeFixture, runFindClickScenario } from './find-touch-runtime-fixture.ts';

beforeEach(() => {
  resetFindTouchRuntimeFixture();
});

test('find with click matches unlabelled iOS cell by descendant button label (#6052)', async () => {
  const { response } = await runFindClickScenario({
    positionals: ['role=cell label=About', 'click'],
    nodes: [
      { index: 0, type: 'XCUIElementTypeApplication', depth: 0 },
      {
        index: 1,
        parentIndex: 0,
        type: 'XCUIElementTypeCell',
        hittable: true,
        depth: 1,
        rect: { x: 0, y: 100, width: 390, height: 44 },
      },
      {
        index: 2,
        parentIndex: 1,
        type: 'XCUIElementTypeButton',
        label: 'About',
        hittable: true,
        depth: 2,
        rect: { x: 16, y: 100, width: 100, height: 44 },
      },
    ],
  });

  expect(response.ok).toBe(true);
  if (!response.ok) return;
  const data = response.data as Record<string, unknown>;
  expect(data.ref).toBe('@e2');
});
