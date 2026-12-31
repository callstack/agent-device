import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import * as hostProcess from '@agent-device/host-kit/process';
import {
  bindTestCommandHost,
  createLiveTestHostEnvironment,
  createTestHostEnvironment,
  mkdtempForTestSync,
  pinOwnProcessStartTime,
} from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';

vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/device-selection/dispatch-resolve')>();
  const { selectionFromResolveTargetDevice } =
    await import('../../../__tests__/support/device-selection-stub.ts');
  const resolveTargetDevice = vi.fn();
  return {
    ...actual,
    resolveTargetDevice,
    resolveTargetDeviceSelection: vi.fn(selectionFromResolveTargetDevice(resolveTargetDevice)),
  };
});
vi.mock('../../../core/device/device-ready.ts', () => ({
  ensureDeviceReady: vi.fn(async () => {}),
}));
vi.mock('@agent-device/platform-android/mechanics', () => ({
  activateAndroidTestIme: vi.fn(async () => ({ activated: false })),
  restoreAndroidTestIme: vi.fn(async () => ({ restored: false, reason: 'no-record' })),
  stopAndroidHostSnapshotHelperSession: vi.fn(async () => {}),
  resolveAndroidPackageForOpen: vi.fn(),
  inferAndroidPackageAfterOpen: vi.fn(
    async (_device, _target, currentAppBundleId) => currentAppBundleId,
  ),
}));
pinOwnProcessStartTime(hostProcess);

import { resolveTargetDevice } from '@agent-device/device-selection/dispatch-resolve';
import {
  dispatchApplicationLifecycleEffect,
  prepareApplicationOpenFixture,
} from '../../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import {
  bindLifecycleRuntime,
  inspectLifecycleRuntimeFacts,
} from '../../../__tests__/support/application-lifecycle-runtime-harness.ts';
import { platformResourceCleanupFixture } from '../../../__tests__/support/platform-resource-cleanup-fixture.ts';
import { makeAuthoringSession } from '../../../__tests__/support/session-factories.ts';
import { clearRequestCanceled, markRequestCanceled } from '@agent-device/host-kit/request';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { SessionStore } from '../../../core/session-store.ts';
import { handleSessionOpenCommands } from '../../session-lifecycle/internal/session-open.ts';

bindTestCommandHost();

const mockDispatch = vi.mocked(dispatchApplicationLifecycleEffect);
const mockPrepareApplicationOpen = vi.mocked(prepareApplicationOpenFixture);
const mockResolveTargetDevice = vi.mocked(resolveTargetDevice);

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

const android: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

const keptHostRequest = 'kept-host-failed-open';
const openFailure = new Error('open failed');
test.each([
  {
    name: 'fails before the launch stops the kept host',
    arrange: () => mockPrepareApplicationOpen.mockRejectedValueOnce(openFailure),
    calls: { launches: 0, stops: 1 },
  },
  {
    name: 'fails at the launch stops the kept host',
    arrange: () => mockDispatch.mockRejectedValueOnce(openFailure),
    calls: { launches: 1, stops: 1 },
  },
  {
    name: 'is canceled once launched stops the kept host',
    arrange: () => markRequestCanceled(keptHostRequest),
    calls: { launches: 1, stops: 1 },
  },
  {
    name: 'fails while another session uses the device leaves its host alone',
    arrange: (store: SessionStore) =>
      mockPrepareApplicationOpen.mockImplementationOnce(async () => {
        store.publish('other', { ...makeAuthoringSession('other'), device: android });
        throw openFailure;
      }),
    calls: { launches: 0, stops: 0 },
  },
])('a new-session open that $name', async ({ arrange, calls }) => {
  const stateDir = mkdtempForTestSync('agent-device-open-kept-host-');
  vi.stubEnv('AGENT_DEVICE_CLAIMS_DIR', path.join(stateDir, 'claims'));
  const store = new SessionStore(path.join(stateDir, 'sessions'), createLiveTestHostEnvironment());
  const platformResourceCleanup = platformResourceCleanupFixture();
  mockResolveTargetDevice.mockResolvedValue(android);
  mockDispatch.mockResolvedValue(undefined);
  arrange(store);
  try {
    const opened = await handleSessionOpenCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      platformResourceCleanup,
      inspectFacts: inspectLifecycleRuntimeFacts,
      bindDevice: bindLifecycleRuntime,
      reconcileOrphanedDeviceClaim: async () => ({
        status: 'retained',
        reason: 'test-no-recovery',
      }),
      req: {
        command: 'open',
        token: 'test',
        session: 'kept-host',
        positionals: ['Demo'],
        flags: { platform: 'android' },
        meta: { requestId: keptHostRequest },
      },
      sessionName: 'kept-host',
      logPath: path.join(stateDir, 'daemon.log'),
      sessionStore: store,
    }).catch(() => ({ ok: false }));
    assert.equal(opened.ok, false);
    const stops = platformResourceCleanup.stopKeptExecutionHost.mock.calls.length;
    assert.deepEqual({ launches: mockDispatch.mock.calls.length, stops }, calls);
  } finally {
    clearRequestCanceled(keptHostRequest);
  }
});
