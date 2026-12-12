import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import { test, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';
import type { ApplicationLifecycleRuntimeOperations } from '@agent-device/contracts/application-lifecycle-runtime';
import { lifecycleOperationsSpy } from '../../../../__tests__/support/lifecycle-operations-spy.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';

const { mockResolveTargetDevice } = vi.hoisted(() => ({
  mockResolveTargetDevice: vi.fn(),
}));

vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/device-selection/dispatch-resolve')>();
  const { selectionFromResolveTargetDevice } =
    await import('../../../../__tests__/support/device-selection-stub.ts');
  return {
    ...actual,
    resolveTargetDevice: mockResolveTargetDevice,
    resolveTargetDeviceSelection: vi.fn(selectionFromResolveTargetDevice(mockResolveTargetDevice)),
  };
});
vi.mock('../../../../core/device/device-ready.ts', () => ({
  ensureDeviceReady: vi.fn(async () => {}),
}));
vi.mock('@agent-device/host-kit/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/process')>();
  return { ...actual, readProcessStartTime: vi.fn(() => 'test-process-start') };
});

import { handleSessionCommands } from '../../../../__tests__/support/handlers/session-command-harness.ts';
import {
  dispatchApplicationLifecycleEffect,
  resolveOpenTargetFixture,
} from '../../../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import {
  makeAppleSimulator,
  makeSession,
  makeSessionStore,
  noopInvoke,
} from './session-open-runtime.fixtures.ts';
import {
  mkdtempForTestSync,
  bindTestCommandHost,
  createTestHostEnvironment,
} from '@agent-device/test-kit';

bindTestCommandHost();

const mockResolveOpenTarget = vi.mocked(resolveOpenTargetFixture);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(dispatchApplicationLifecycleEffect).mockImplementation(async () => ({}));
});

test('a bare URL open hands the lifecycle the session app only when an open named it', async () => {
  mockResolveTargetDevice.mockResolvedValue(makeAppleSimulator());
  // The real rule: a deep link keeps the session app, else resolves to the URL's scheme owner.
  mockResolveOpenTarget.mockImplementation(async (_device, _direct, input) => {
    const appBundleId = input.target?.includes('://')
      ? (input.currentAppBundleId ?? 'com.example.owner')
      : input.target;
    return { appBundleId, appName: appBundleId };
  });
  const openApplication = vi.fn<ApplicationLifecycleRuntimeOperations['openApplication']>(
    async () => ({ timing: {} }),
  );
  const { loader } = lifecycleOperationsSpy({ openApplication });
  let sessionStore = makeSessionStore();
  const open = async (
    sessionName: string,
    positionals: string[],
    flags: Record<string, unknown> = {},
  ) => {
    const response = await handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      lifecycleOperationsLoader: loader,
      req: { token: 't', session: sessionName, command: 'open', positionals, flags },
      sessionName,
      logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
      sessionStore,
      invoke: noopInvoke,
    });
    expect(response?.ok, JSON.stringify(response)).toBe(true);
    return openApplication.mock.lastCall?.[0].boundAppBundleId;
  };

  await open('named', ['com.example.app']);
  expect(await open('named', ['demo://pair'])).toBe('com.example.app');

  sessionStore = makeSessionStore();
  mockResolveTargetDevice.mockResolvedValue(makeAppleSimulator('sim-2'));
  expect(await open('url-only', ['demo://first'])).toBeUndefined();
  // The session app came from the first URL's lookup, so the second URL cannot be confirmed for it.
  expect(await open('url-only', ['demo://second'])).toBeUndefined();
  // A relaunch that passes no app does not name the one the URL resolved.
  await open('url-only', [], { relaunch: true });
  expect(await open('url-only', ['demo://after-relaunch'])).toBeUndefined();
  await open('url-only', ['com.example.owner']);
  expect(await open('url-only', ['demo://third'])).toBe('com.example.owner');

  // A snapshot attach bound the app without naming it, so neither URL is confirmed for it.
  sessionStore = makeSessionStore();
  const attachedDevice = makeAppleSimulator('sim-3');
  mockResolveTargetDevice.mockResolvedValue(attachedDevice);
  sessionStore.publish('attached', {
    ...makeSession('attached', attachedDevice),
    appBundleId: 'com.example.attached',
    appName: 'com.example.attached',
    appProvenance: 'attached',
  });
  // A relaunch that passes no app does not name the attached one either.
  await open('attached', [], { relaunch: true });
  expect(await open('attached', ['demo://first'])).toBeUndefined();
  expect(await open('attached', ['demo://second'])).toBeUndefined();
});
