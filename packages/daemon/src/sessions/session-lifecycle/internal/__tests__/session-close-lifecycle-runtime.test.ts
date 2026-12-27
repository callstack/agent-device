import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import { beforeEach, expect, test, vi } from 'vitest';

import path from 'node:path';
import { SessionStore } from '../../../../core/session-store.ts';
import type { DaemonRequest } from '../../../../core/daemon-request.ts';
import type { SessionState } from '../../../../core/session-state.ts';
import type { CloseApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import {
  activateCompleteRefFrame,
  readSessionRuntimeRevision,
  refFrameState,
} from '../../../../core/ref-frame.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';

import {
  handleSessionCommands,
  mockBindDeviceRuntime,
  mockInspectDeviceRuntimeFacts,
} from '../../../../__tests__/support/handlers/session-command-harness.ts';
import { lifecycleRuntimeFacts } from '../../../../__tests__/support/application-lifecycle-runtime-harness.ts';
import {
  clearRuntimeHintsFixture,
  dispatchApplicationLifecycleEffect,
} from '../../../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import {
  bindTestCommandHost,
  createLiveTestHostEnvironment,
  createTestHostEnvironment,
  mkdtempForTestSync,
} from '@agent-device/test-kit';

bindTestCommandHost();

const mockDispatch = vi.mocked(dispatchApplicationLifecycleEffect);
const noopInvoke = async (_req: DaemonRequest): Promise<DaemonResponse> => ({ ok: true, data: {} });

function makeSessionStore(): SessionStore {
  const root = mkdtempForTestSync('agent-device-session-close-lifecycle-runtime-');
  return new SessionStore(path.join(root, 'sessions'), createLiveTestHostEnvironment());
}

function makeSession(name: string, device: SessionState['device']): SessionState {
  return { name, device, createdAt: Date.now(), actions: [] };
}

function closeRequest(
  session: string,
  positionals: string[],
  internal?: DaemonRequest['internal'],
) {
  return {
    token: 't',
    session,
    command: 'close' as const,
    positionals,
    flags: {},
    ...(internal === undefined ? {} : { internal }),
  };
}

async function close(params: {
  sessionName: string;
  sessionStore: SessionStore;
  positionals?: string[];
  internal?: DaemonRequest['internal'];
  bindDevice?: Parameters<typeof handleSessionCommands>[0]['bindDevice'];
}) {
  return await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: closeRequest(params.sessionName, params.positionals ?? [], params.internal),
    sessionName: params.sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore: params.sessionStore,
    invoke: noopInvoke,
    bindDevice: params.bindDevice,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

test('an app-only close without a target fails before admission or ref-frame expiry', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-app-only-close-without-target';
  const device = {
    platform: 'android' as const,
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const session = makeSession(sessionName, device);
  activateCompleteRefFrame(session);
  sessionStore.publish(sessionName, session);
  const revisionBeforeClose = readSessionRuntimeRevision(session);

  const response = await close({
    sessionName,
    sessionStore,
    internal: { closeAppOnly: true },
  });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGS', message: 'App-only close requires an app target' },
  });
  expect(mockInspectDeviceRuntimeFacts).not.toHaveBeenCalled();
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
  expect(mockDispatch).not.toHaveBeenCalled();
  expect(readSessionRuntimeRevision(session)).toBe(revisionBeforeClose);
  expect(refFrameState(session)).toBe('active');
  expect(sessionStore.get(sessionName)).toBe(session);
});

test.each([false, true])(
  'app-only close refuses release-only facts before binding or ending the session (kill=%s)',
  async (killApp) => {
    const sessionStore = makeSessionStore();
    const sessionName = 'disconnected-provider-app-only-close';
    const session = makeSession(sessionName, {
      platform: 'android',
      id: 'adc-fixture',
      name: 'ADC fixture',
      kind: 'device',
      target: 'mobile',
    });
    session.appBundleId = 'com.example.app';
    activateCompleteRefFrame(session);
    sessionStore.publish(sessionName, session);
    mockInspectDeviceRuntimeFacts.mockImplementationOnce(async (candidate) => {
      const facts = lifecycleRuntimeFacts(candidate);
      return {
        ...facts,
        operations: {
          ...facts.operations,
          closeApplication: { available: true as const },
          finalizeApplicationClose: { available: true as const },
          resolveOpenTarget: {
            available: false as const,
            reason: 'provider-session-unavailable' as const,
          },
        },
      };
    });

    const response = await close({
      sessionName,
      sessionStore,
      positionals: ['com.example.app'],
      internal: { closeAppOnly: true, ...(killApp ? { killApp: true } : {}) },
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: 'UNSUPPORTED_OPERATION', details: { reason: 'provider-session-unavailable' } },
    });
    expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledOnce();
    expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(refFrameState(session)).toBe('active');
    expect(sessionStore.get(sessionName)).toBe(session);
  },
);

test('close rejects a false close-target fact before its one implementation bind', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'close-false-fact';
  const device = {
    platform: 'android' as const,
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator' as const,
    booted: true,
  };
  sessionStore.publish(sessionName, makeSession(sessionName, device));
  mockInspectDeviceRuntimeFacts.mockImplementationOnce(async (candidate) => {
    const facts = lifecycleRuntimeFacts(candidate);
    const unavailable = {
      available: false as const,
      reason: 'unsupported-provider-mode' as const,
      hint: 'Close is unavailable for this exact provider-owned cell.',
    };
    return {
      ...facts,
      operations: {
        ...facts.operations,
        closeApplication: unavailable,
        finalizeApplicationClose: unavailable,
      },
    };
  });

  const response = await close({ sessionName, sessionStore, positionals: ['com.example.demo'] });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'UNSUPPORTED_OPERATION', message: 'close is not supported on this device' },
  });
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledTimes(1);
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
  expect(mockDispatch).not.toHaveBeenCalled();
  expect(sessionStore.get(sessionName)).toMatchObject({ name: sessionName });
});

test('close expires the ref frame immediately before its admitted platform mutation', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'close-ref-frame-seam';
  const device = {
    platform: 'android' as const,
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const session = makeSession(sessionName, device);
  session.appBundleId = 'com.example.app';
  sessionStore.publish(sessionName, session);
  mockDispatch.mockImplementationOnce(async () => {
    expect(refFrameState(session)).toBe('expired');
  });

  const response = await close({
    sessionName,
    sessionStore,
    positionals: ['com.example.app'],
    internal: { closeAppOnly: true },
  });

  expect(response?.ok).toBe(true);
  expect(mockDispatch).toHaveBeenCalledOnce();
});

test('an app-only kill close carries mode kill while a stop close carries none', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-app-only-kill-carries-mode';
  const device = {
    platform: 'android' as const,
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const session = makeSession(sessionName, device);
  session.appBundleId = 'com.example.app';
  sessionStore.publish(sessionName, session);
  const seenModes: Array<CloseApplicationInput['mode']> = [];
  const bindDevice: Parameters<typeof close>[0]['bindDevice'] = async (boundDevice, use) => {
    const binding = await mockBindDeviceRuntime(boundDevice, use);
    return {
      ...binding,
      operations: {
        ...binding.operations,
        closeApplication: async (input: CloseApplicationInput) => {
          expect(input.endingSession).toBeUndefined();
          seenModes.push(input.mode);
        },
      },
    };
  };

  const killed = await close({
    sessionName,
    sessionStore,
    positionals: ['com.example.app'],
    internal: { closeAppOnly: true, killApp: true },
    bindDevice,
  });
  const stopped = await close({
    sessionName,
    sessionStore,
    positionals: ['com.example.app'],
    internal: { closeAppOnly: true },
    bindDevice,
  });

  expect(killed?.ok).toBe(true);
  expect(stopped?.ok).toBe(true);
  expect(seenModes).toEqual(['kill', undefined]);
});

test('app-only close expires the rebuilt record after admission, preserving the captured snapshot', async () => {
  const sessionStore = makeSessionStore();
  const address = 'cwd:close:default';
  const session = makeSession('default', {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  });
  session.appBundleId = 'com.example.app';
  activateCompleteRefFrame(session);
  const ref = sessionStore.publish(address, session);
  mockInspectDeviceRuntimeFacts.mockImplementationOnce(async (candidate) => {
    sessionStore.update(ref, { appName: 'Updated during admission' });
    return lifecycleRuntimeFacts(candidate);
  });

  const response = await close({
    sessionName: address,
    sessionStore,
    positionals: ['com.example.app'],
    internal: { closeAppOnly: true },
  });

  expect(response?.ok).toBe(true);
  expect(refFrameState(sessionStore.requireCurrent(ref))).toBe('expired');
  expect(sessionStore.requireCurrent(ref).appName).toBe('Updated during admission');
  expect(refFrameState(ref.session)).toBe('active');
  expect(mockDispatch).toHaveBeenCalledOnce();
});

test('a close-capable runtime with false runtime-hints facts never asks the platform to clear hints', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'harmony-close-without-runtime-hints';
  const device = {
    platform: 'harmonyos' as const,
    id: 'harmony-device-1',
    name: 'Harmony device',
    kind: 'device' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const session = makeSession(sessionName, device);
  session.appBundleId = 'com.example.harmony';
  sessionStore.publish(sessionName, session);
  mockInspectDeviceRuntimeFacts.mockImplementationOnce(async (candidate) => {
    const facts = lifecycleRuntimeFacts(candidate);
    return {
      ...facts,
      operations: {
        ...facts.operations,
        clearRuntimeHints: {
          available: false as const,
          reason: 'unsupported-platform-leaf' as const,
        },
      },
    };
  });

  const response = await close({
    sessionName,
    sessionStore,
    positionals: ['com.example.harmony'],
  });

  expect(response?.ok).toBe(true);
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledTimes(1);
  expect(mockBindDeviceRuntime).toHaveBeenCalledTimes(1);
  expect(mockDispatch).toHaveBeenCalledOnce();
  expect(clearRuntimeHintsFixture).not.toHaveBeenCalled();
});

test('an app-only close with stored hints selects no runtime-hint cleanup sibling', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-app-only-close-stored-runtime-hints';
  const device = {
    platform: 'android' as const,
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const session = makeSession(sessionName, device);
  session.appBundleId = 'com.example.app';
  sessionStore.publish(sessionName, session);
  sessionStore.setRuntimeHints(sessionName, { platform: 'android', metroHost: '10.0.2.2' });
  mockInspectDeviceRuntimeFacts.mockImplementationOnce(async (candidate) => {
    const facts = lifecycleRuntimeFacts(candidate);
    return {
      ...facts,
      operations: {
        ...facts.operations,
        clearRuntimeHints: {
          available: false as const,
          reason: 'unsupported-provider-mode' as const,
        },
      },
    };
  });

  const response = await close({
    sessionName,
    sessionStore,
    positionals: ['com.example.app'],
    internal: { closeAppOnly: true },
  });

  expect(response?.ok).toBe(true);
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledTimes(1);
  expect(mockBindDeviceRuntime).toHaveBeenCalledTimes(1);
  expect(mockDispatch).toHaveBeenCalledOnce();
  expect(clearRuntimeHintsFixture).not.toHaveBeenCalled();
  expect(sessionStore.getRuntimeHints(sessionName)?.hints).toEqual({
    platform: 'android',
    metroHost: '10.0.2.2',
  });
});

test('a close with persisted native hints fails closed when the distinct cleanup fact is false', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-device-close-stale-runtime-hints';
  const device = {
    platform: 'apple' as const,
    appleOs: 'ios' as const,
    id: 'ios-device-1',
    name: 'iPhone',
    kind: 'device' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const session = makeSession(sessionName, device);
  session.appBundleId = 'com.example.app';
  sessionStore.publish(sessionName, session);
  sessionStore.setRuntimeHints(sessionName, { platform: 'ios', metroHost: '10.0.2.2' });
  mockInspectDeviceRuntimeFacts.mockImplementationOnce(async (candidate) => {
    const facts = lifecycleRuntimeFacts(candidate);
    return {
      ...facts,
      operations: {
        ...facts.operations,
        clearRuntimeHints: {
          available: false as const,
          reason: 'unsupported-device-kind' as const,
        },
      },
    };
  });

  const response = await close({ sessionName, sessionStore });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'UNSUPPORTED_OPERATION', message: 'close is not supported on this device' },
  });
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledTimes(1);
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
  expect(mockDispatch).not.toHaveBeenCalled();
  expect(clearRuntimeHintsFixture).not.toHaveBeenCalled();
  expect(sessionStore.get(sessionName)).toMatchObject({ name: sessionName });
});

test.each([undefined, 'com.example.bound'])(
  'Android close clears admitted hints once for the bound or current app (%s)',
  async (boundApp) => {
    const sessionStore = makeSessionStore();
    const sessionName = 'android-close-runtime-hints';
    const device = {
      platform: 'android' as const,
      id: 'emulator-5554',
      name: 'Pixel',
      kind: 'emulator' as const,
      target: 'mobile' as const,
      booted: true,
    };
    const session = makeSession(sessionName, device);
    session.appBundleId = 'com.example.app';
    sessionStore.publish(sessionName, session);
    sessionStore.setRuntimeHints(
      sessionName,
      {
        platform: 'android',
        metroHost: '10.0.2.2',
        metroPort: 8081,
      },
      boundApp,
    );

    const response = await close({ sessionName, sessionStore });

    expect(response?.ok).toBe(true);
    expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledTimes(1);
    expect(mockBindDeviceRuntime).toHaveBeenCalledTimes(1);
    expect(clearRuntimeHintsFixture).toHaveBeenCalledOnce();
    expect(clearRuntimeHintsFixture).toHaveBeenCalledWith(
      expect.objectContaining({
        device,
        appId: boundApp ?? 'com.example.app',
        values: expect.objectContaining({ metroHost: '10.0.2.2', metroPort: '8081' }),
      }),
    );
  },
);

test('close without an app closes the session app, and a session with no app closes without one', async () => {
  const sessionStore = makeSessionStore();
  const device = {
    platform: 'android' as const,
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const withApp = makeSession('close-session-app', device);
  withApp.appBundleId = 'com.example.app';
  sessionStore.publish(withApp.name, withApp);
  sessionStore.publish('close-no-app', makeSession('close-no-app', device));
  const closed: Array<readonly string[]> = [];
  const bindDevice: Parameters<typeof close>[0]['bindDevice'] = async (boundDevice, use) => {
    const binding = await mockBindDeviceRuntime(boundDevice, use);
    return {
      ...binding,
      operations: {
        ...binding.operations,
        closeApplication: async (input: CloseApplicationInput) => {
          closed.push(input.positionals);
        },
      },
    };
  };

  const appClose = await close({ sessionName: withApp.name, sessionStore, bindDevice });
  const noAppClose = await close({ sessionName: 'close-no-app', sessionStore, bindDevice });

  expect(appClose?.ok).toBe(true);
  expect(noAppClose?.ok).toBe(true);
  expect(closed).toEqual([['com.example.app']]);
  expect(sessionStore.get(withApp.name)).toBeUndefined();
  expect(sessionStore.get('close-no-app')).toBeUndefined();
});

test('a bare close leaves an attached app running, and close <app> still closes it', async () => {
  const sessionStore = makeSessionStore();
  const device = {
    platform: 'apple' as const,
    id: 'sim-attached',
    name: 'iPhone 17',
    kind: 'simulator' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const attached = (name: string): SessionState => ({
    ...makeSession(name, device),
    appBundleId: 'com.example.app',
    appProvenance: 'attached',
  });
  sessionStore.publish('close-attached', attached('close-attached'));
  sessionStore.publish('close-attached-named', attached('close-attached-named'));
  const closed: Array<readonly string[]> = [];
  const bindDevice: Parameters<typeof close>[0]['bindDevice'] = async (boundDevice, use) => {
    const binding = await mockBindDeviceRuntime(boundDevice, use);
    return {
      ...binding,
      operations: {
        ...binding.operations,
        closeApplication: async (input: CloseApplicationInput) => {
          closed.push(input.positionals);
        },
      },
    };
  };

  const bareClose = await close({ sessionName: 'close-attached', sessionStore, bindDevice });
  const namedClose = await close({
    sessionName: 'close-attached-named',
    sessionStore,
    positionals: ['com.example.app'],
    bindDevice,
  });

  expect(bareClose?.ok).toBe(true);
  expect(namedClose?.ok).toBe(true);
  expect(closed).toEqual([['com.example.app']]);
  expect(sessionStore.get('close-attached')).toBeUndefined();
  expect(sessionStore.get('close-attached-named')).toBeUndefined();
});
