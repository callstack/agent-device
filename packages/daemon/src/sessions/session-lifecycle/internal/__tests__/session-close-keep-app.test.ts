import { beforeEach, expect, test, vi } from 'vitest';
import type { ApplicationLifecycleRuntimeOperations } from '@agent-device/contracts/application-lifecycle-runtime';
import { bindTestCommandHost, createTestHostEnvironment } from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';
import { lifecycleOperationsSpy } from '../../../../__tests__/support/lifecycle-operations-spy.ts';
import { platformResourceCleanupFixture } from '../../../../__tests__/support/platform-resource-cleanup-fixture.ts';
import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import {
  sessionCloseShutdownFixture,
  type SessionState,
} from './session-close-shutdown.fixtures.ts';

bindTestCommandHost();

const {
  handleSessionCommands,
  LeaseRegistry,
  makeSession,
  makeSessionStore,
  noopInvoke,
  path,
  resetSessionCloseShutdownMocks,
} = sessionCloseShutdownFixture;

beforeEach(resetSessionCloseShutdownMocks);

function androidSession(sessionName: string, appBundleId = 'com.google.android.deskclock') {
  const device: SessionState['device'] = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel_9_API_35',
    kind: 'emulator',
    booted: true,
  };
  return {
    ...makeSession(sessionName, device),
    appBundleId,
  };
}

test('close --keep-app ends the session and stops the helper without stopping the app', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-keep-app';
  sessionStore.publish(sessionName, androidSession(sessionName));
  const closeApplication = vi.fn<ApplicationLifecycleRuntimeOperations['closeApplication']>(
    async () => {},
  );
  const finalizeApplicationClose = vi.fn<
    NonNullable<ApplicationLifecycleRuntimeOperations['finalizeApplicationClose']>
  >(async () => ({}));
  const { loader } = lifecycleOperationsSpy({ closeApplication, finalizeApplicationClose });
  const platformCleanup = platformResourceCleanupFixture();

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    lifecycleOperationsLoader: loader,
    platformResourceCleanup: platformCleanup,
    req: {
      token: 't',
      session: sessionName,
      command: 'close',
      positionals: [],
      flags: { keepApp: true },
    },
    sessionName,
    logPath: path.join(sessionStore.resolveDaemonStateDir(), 'daemon.log'),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    invoke: noopInvoke,
  });

  expect(response).toMatchObject({ ok: true });
  expect(closeApplication).not.toHaveBeenCalled();
  expect(finalizeApplicationClose).toHaveBeenCalledWith(
    expect.objectContaining({ keepsApp: true }),
  );
  expect(platformCleanup.stopSnapshotHelper).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'emulator-5554' }),
    'local-claim',
  );
  expect(sessionStore.get(sessionName)).toBeUndefined();
});

test('plain close still stops the session app when --keep-app is not set', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-plain-close';
  sessionStore.publish(sessionName, androidSession(sessionName));
  const closeApplication = vi.fn<ApplicationLifecycleRuntimeOperations['closeApplication']>(
    async () => {},
  );
  const finalizeApplicationClose = vi.fn<
    NonNullable<ApplicationLifecycleRuntimeOperations['finalizeApplicationClose']>
  >(async () => ({}));
  const { loader } = lifecycleOperationsSpy({ closeApplication, finalizeApplicationClose });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    lifecycleOperationsLoader: loader,
    platformResourceCleanup: platformResourceCleanupFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: 'close',
      positionals: [],
      flags: {},
    },
    sessionName,
    logPath: path.join(sessionStore.resolveDaemonStateDir(), 'daemon.log'),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    invoke: noopInvoke,
  });

  expect(response).toMatchObject({ ok: true });
  expect(closeApplication).toHaveBeenCalledOnce();
  expect(closeApplication).toHaveBeenCalledWith(
    expect.objectContaining({ positionals: ['com.google.android.deskclock'] }),
  );
  expect(sessionStore.get(sessionName)).toBeUndefined();
});

test('close <app> --keep-app rejects with INVALID_ARGS and leaves the session open', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-keep-app-positional';
  sessionStore.publish(sessionName, androidSession(sessionName));
  const closeApplication = vi.fn<ApplicationLifecycleRuntimeOperations['closeApplication']>(
    async () => {},
  );
  const finalizeApplicationClose = vi.fn<
    NonNullable<ApplicationLifecycleRuntimeOperations['finalizeApplicationClose']>
  >(async () => ({}));
  const { loader } = lifecycleOperationsSpy({ closeApplication, finalizeApplicationClose });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    lifecycleOperationsLoader: loader,
    platformResourceCleanup: platformResourceCleanupFixture(),
    req: {
      token: 't',
      session: sessionName,
      command: 'close',
      positionals: ['com.google.android.deskclock'],
      flags: { keepApp: true },
    },
    sessionName,
    logPath: path.join(sessionStore.resolveDaemonStateDir(), 'daemon.log'),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    invoke: noopInvoke,
  });

  expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
  expect(closeApplication).not.toHaveBeenCalled();
  expect(sessionStore.get(sessionName)).toBeDefined();
});
