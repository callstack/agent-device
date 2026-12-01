import { beforeEach, expect, test, vi } from 'vitest';
import { makeIosSession } from '../../__tests__/support/session-factories.ts';
import {
  makeSessionStore,
  snapshotRequest,
} from '../../__tests__/support/handlers/snapshot-handler.fixtures.ts';
import { handleSnapshotCommands } from './snapshot.ts';
import { legacyDispatchCapture } from '../../__tests__/support/legacy-snapshot-capture-fixture.ts';
import { snapshotRuntimeFixture } from '../../__tests__/support/snapshot-runtime-fixture.ts';
import { forwardingCreateCommandSurfaceWithAnnotations as testCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';

vi.mock('../../core/snapshot-interactor-capture.ts', async () => {
  const fixture = await import('../../__tests__/support/legacy-snapshot-capture-fixture.ts');
  return { captureSnapshotWithInteractor: fixture.captureSnapshotThroughLegacyDispatchFixture };
});

beforeEach(() => {
  legacyDispatchCapture.mockReset();
});

test('a recorded snapshot reports its node count in the session event log', async () => {
  const sessionName = 'default';
  const sessionStore = makeSessionStore();
  sessionStore.publish(
    sessionName,
    makeIosSession(sessionName, { appBundleId: 'com.example.app' }),
  );
  legacyDispatchCapture.mockResolvedValue({
    backend: 'xctest',
    truncated: false,
    nodes: ['General', 'Privacy', 'Battery'].map((label, index) => ({
      index,
      depth: 0,
      type: 'Button',
      label,
      rect: { x: 0, y: index * 44, width: 100, height: 44 },
      hittable: true,
    })),
  });

  const response = await handleSnapshotCommands({
    createCommandSurface: testCreateCommandSurface,
    req: snapshotRequest(sessionName, 'snapshot'),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
    ...snapshotRuntimeFixture(),
  });
  expect(response?.ok).toBe(true);

  await sessionStore.flushEvents(sessionName);
  const recorded = sessionStore
    .readEvents(sessionName)
    .events.filter((event) => event.kind === 'action.recorded');
  expect(recorded.map((event) => event.details?.nodeCount)).toEqual([3]);
});
