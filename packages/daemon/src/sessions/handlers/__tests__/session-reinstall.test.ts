import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
} from '@agent-device/host-kit/request';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  bindTestCommandHost,
  createLiveTestHostEnvironment,
  createTestHostEnvironment,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import {
  prepareUploadedArtifact,
  trackUploadedArtifact,
} from '../../../resources/artifact-tracking.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import { SessionStore } from '../../../core/session-store.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionState } from '../../../core/session-state.ts';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';

vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/device-selection/dispatch-resolve')>();
  return { ...actual, resolveTargetDevice: vi.fn() };
});

import { resolveTargetDevice } from '@agent-device/device-selection/dispatch-resolve';
import {
  handleSessionCommands,
  mockBindDeviceRuntime,
  mockDeployAppRuntime,
  mockInspectDeviceRuntimeFacts,
} from '../../../__tests__/support/handlers/session-command-harness.ts';

bindTestCommandHost();

function makeStore(): SessionStore {
  return new SessionStore(
    path.join(mkdtempForTestSync('agent-device-session-app-deploy-'), 'sessions'),
    createLiveTestHostEnvironment(),
  );
}

function makeSession(name: string, device: SessionState['device']): SessionState {
  return { name, device, createdAt: Date.now(), actions: [] };
}

const invoke = async (_req: DaemonRequest): Promise<DaemonResponse> => ({
  ok: false,
  error: { code: 'INVALID_ARGS', message: 'invoke should not be called in app deploy tests' },
});

beforeEach(() => {
  mockDeployAppRuntime.mockReset();
  mockDeployAppRuntime.mockResolvedValue({});
  vi.mocked(resolveTargetDevice).mockReset();
});

test('reinstall requires active session or explicit device selector', async () => {
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'reinstall',
      positionals: ['com.example.app', '/tmp/app.apk'],
      flags: {},
    },
    sessionName: 'default',
    logPath: '/tmp/daemon.log',
    sessionStore: makeStore(),
    invoke,
  });
  expect(response).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGS' },
  });
  if (response?.ok !== false) return;
  expect(response.error.message).toMatch(/active session or an explicit device selector/i);
});

test('reinstall validates required args before runtime admission', async () => {
  const store = makeStore();
  store.publish(
    'default',
    makeSession('default', {
      platform: 'apple',
      appleOs: 'ios',
      id: 'sim-1',
      name: 'iPhone',
      kind: 'simulator',
      booted: true,
    }),
  );
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'reinstall',
      positionals: ['com.example.app'],
      flags: {},
    },
    sessionName: 'default',
    logPath: '/tmp/daemon.log',
    sessionStore: store,
    invoke,
  });
  expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
  expect(mockInspectDeviceRuntimeFacts).not.toHaveBeenCalled();
  expect(mockBindDeviceRuntime).not.toHaveBeenCalled();
});

test('install binds the deployment use exactly once after one facts admission', async () => {
  const store = makeStore();
  const session = makeSession('default', {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const root = mkdtempForTestSync('agent-device-install-runtime-');
  const appPath = path.join(root, 'Sample.apk');
  fs.writeFileSync(appPath, 'placeholder');
  mockDeployAppRuntime.mockImplementation(async (input) => {
    expect(input).toEqual({ app: '', appPath, replaceExisting: false });
    return { packageName: 'com.example.detected', appName: 'Detected App' };
  });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'install',
      positionals: [appPath],
      flags: {},
    },
    sessionName: session.name,
    logPath: '/tmp/daemon.log',
    sessionStore: store,
    invoke,
  });

  expect(response).toMatchObject({
    ok: true,
    data: {
      platform: 'android',
      app: 'com.example.detected',
      appId: 'com.example.detected',
      package: 'com.example.detected',
      appName: 'Detected App',
    },
  });
  expect(mockInspectDeviceRuntimeFacts).toHaveBeenCalledOnce();
  expect(mockBindDeviceRuntime).toHaveBeenCalledOnce();
  expect(mockBindDeviceRuntime.mock.calls[0]?.[1]).toMatchObject({
    required: ['deployApp'],
    conditional: ['ensureReady'],
  });
});

test('install resolves a relative app path against the caller cwd, not the daemon cwd', async () => {
  const store = makeStore();
  const session = makeSession('default', {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const root = mkdtempForTestSync('agent-device-install-caller-cwd-');
  const callerCwd = path.join(root, 'caller');
  fs.mkdirSync(callerCwd);
  const appPath = path.join(callerCwd, 'Sample.apk');
  fs.writeFileSync(appPath, 'placeholder');

  const response = await handleSessionCommands({
    host: createTestHostEnvironment({ cwd: path.join(root, 'daemon') }),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'install',
      positionals: ['./Sample.apk'],
      flags: {},
      meta: { cwd: callerCwd },
    },
    sessionName: session.name,
    logPath: '/tmp/daemon.log',
    sessionStore: store,
    invoke,
  });

  expect(response).toMatchObject({ ok: true });
  expect(mockDeployAppRuntime).toHaveBeenCalledWith(expect.objectContaining({ appPath }));
});

test('install fails closed before binding when its provider owner lacks deployment', async () => {
  const store = makeStore();
  const session = makeSession('default', {
    platform: 'android',
    id: 'provider:android:lease-a',
    name: 'Provider Android',
    kind: 'device',
    booted: true,
  });
  store.publish(session.name, session);
  const root = mkdtempForTestSync('agent-device-install-provider-unavailable-');
  const appPath = path.join(root, 'Sample.apk');
  fs.writeFileSync(appPath, 'placeholder');
  const inspectFacts = vi.fn(async (device) => {
    const facts = await mockInspectDeviceRuntimeFacts(device);
    return {
      ...facts,
      device: { ...facts.device, providerMode: 'provider-runtime' as const },
      operations: {
        ...facts.operations,
        deployApp: { available: false, reason: 'owner-capability-missing' as const },
      },
    };
  }) satisfies InspectDeviceRuntimeFacts;
  const localExecution = vi.fn();
  const bindCalls = vi.fn();
  const bindDevice: BindDeviceRuntime = async (device, use) => {
    bindCalls(device, use);
    localExecution();
    throw new Error('install must not bind after unavailable provider facts');
  };

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'install',
      positionals: [appPath],
      flags: {},
    },
    sessionName: session.name,
    logPath: '/tmp/daemon.log',
    sessionStore: store,
    invoke,
    inspectFacts,
    bindDevice,
  });

  expect(response).toMatchObject({
    ok: false,
    error: { code: 'UNSUPPORTED_OPERATION', details: { reason: 'owner-capability-missing' } },
  });
  expect(inspectFacts).toHaveBeenCalledOnce();
  expect(bindCalls).not.toHaveBeenCalled();
  expect(localExecution).not.toHaveBeenCalled();
  expect(mockDeployAppRuntime).not.toHaveBeenCalled();
});

const artifactId = 'com.example.artifact';
const installCases = [
  { setup: 'provider', read: false, expected: 'com.example.app' },
  { setup: 'artifact', read: true, expected: artifactId },
  { setup: 'unreadable', read: true, expected: undefined },
  { setup: 'replaced', read: false, expected: undefined },
  { setup: 'during-read', read: true, expected: undefined },
  { setup: 'alias', read: true, expected: artifactId },
  { setup: 'retargeted', read: false, expected: undefined },
  { setup: 'parent', read: true, expected: artifactId },
  { setup: 'moved-parent', read: false, expected: undefined },
  { setup: 'plist', read: false, expected: undefined },
  { setup: 'link', read: false, expected: undefined },
  { setup: 'timeout', read: true, expected: undefined },
  { setup: 'expired', read: false, expected: undefined },
] as const;

function installFixture(identity: (typeof installCases)[number]['setup']) {
  const root = mkdtempForTestSync('agent-device-uploaded-artifact-');
  const parentLink = identity === 'parent' || identity === 'moved-parent';
  if (parentLink) {
    fs.mkdirSync(path.join(root, 'nested', 'dir'), { recursive: true });
    fs.symlinkSync(path.join(root, 'nested', 'dir'), path.join(root, 'link'), 'dir');
  }
  const folder = identity === 'plist' || identity === 'link';
  const alias = identity === 'alias' || identity === 'retargeted';
  const appPath = parentLink
    ? root + '/link/../Sample.zip'
    : path.join(root, folder ? 'Sample.app' : 'Sample.zip');
  if (folder) fs.mkdirSync(appPath);
  const file = folder ? path.join(appPath, 'Info.plist') : appPath;
  if (identity === 'link') fs.symlinkSync('elsewhere', file);
  else if (alias) {
    fs.writeFileSync(path.join(root, 'archive'), 'placeholder');
    fs.symlinkSync('archive', file);
  } else fs.writeFileSync(file, 'placeholder');
  const resolved = path.join(
    fs.realpathSync.native(root),
    parentLink ? 'nested' : '',
    path.basename(appPath),
  );
  const uploadedArtifactId = trackUploadedArtifact({ artifactPath: appPath, tempDir: root });
  const supplied = identity === 'provider';
  mockDeployAppRuntime.mockImplementation(async () => {
    if (identity === 'moved-parent') {
      fs.unlinkSync(path.join(root, 'link'));
      fs.symlinkSync(path.join(root, 'nested'), path.join(root, 'link'), 'dir');
      fs.writeFileSync(file, 'replacement');
    }
    if (identity === 'retargeted') {
      fs.writeFileSync(path.join(root, 'another'), 'replacement');
      fs.unlinkSync(file);
      fs.symlinkSync('another', file);
    }
    if (identity === 'replaced' || identity === 'plist') {
      fs.writeFileSync(file + '.new', 'placeholder');
      fs.renameSync(file + '.new', file);
    }
    return supplied ? { bundleId: 'com.example.app' } : {};
  });
  const requestId = 'installed-id';
  const registration = registerRequestAbort(requestId, undefined, {
    resultDeadlineMs: Date.now() + (identity === 'expired' ? 100 : 60_000),
  });
  onTestFinished(() => clearRequestAbortRegistration(registration));
  if (identity === 'timeout') {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }
  const readIosInstallBundleId = vi.fn(async (file: string) => {
    if (identity === 'during-read') fs.writeFileSync(file, 'another build');
    if (identity === 'timeout') return await new Promise<string>(() => {});
    if (identity === 'unreadable' || !fs.existsSync(file)) throw new Error('unreadable');
    return 'com.example.artifact';
  });
  return {
    root,
    appPath,
    resolved,
    uploadedArtifactId,
    supplied,
    requestId,
    readIosInstallBundleId,
  };
}

test.each(installCases)('iOS install identity before cleanup ($setup)', async (row) => {
  const { setup: identity, read, expected } = row;
  const store = makeStore();
  const session = makeSession('default', {
    platform: 'apple',
    appleOs: 'ios',
    id: 'sim-1',
    name: 'iPhone',
    kind: 'simulator',
    booted: true,
  });
  store.publish(session.name, session);
  const {
    root,
    appPath,
    resolved,
    uploadedArtifactId,
    supplied,
    requestId,
    readIosInstallBundleId,
  } = installFixture(identity);
  vi.mocked(resolveTargetDevice).mockResolvedValue(session.device);

  const pending = handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture({ readIosInstallBundleId }),
    req: {
      token: 't',
      session: session.name,
      command: supplied ? 'reinstall' : 'install',
      positionals: [
        ...(identity === 'artifact' || supplied ? ['com.example.app'] : []),
        '/Users/dev/Downloads/Sample.app',
      ],
      flags: {},
      meta: { uploadedArtifactId, requestId },
    },
    sessionName: session.name,
    logPath: '/tmp/daemon.log',
    sessionStore: store,
    invoke,
  });

  if (identity === 'timeout') await vi.advanceTimersByTimeAsync(15_000);
  const response = await pending;
  expect(response?.ok).toBe(true);
  if (identity === 'parent')
    expect(mockDeployAppRuntime).toHaveBeenCalledWith(expect.objectContaining({ appPath }));
  if (read)
    expect(readIosInstallBundleId).toHaveBeenCalledWith(
      resolved,
      identity === 'artifact' ? 'com.example.app' : '',
      expect.any(AbortSignal),
    );
  else expect(readIosInstallBundleId).not.toHaveBeenCalled();
  if (expected === undefined) expect(response).not.toHaveProperty('data.bundleId');
  else expect(response).toMatchObject({ data: { appId: expected, bundleId: expected } });
  expect(fs.existsSync(root)).toBe(false);
});

test('install with another tenant upload ID leaves that upload in place', async () => {
  const store = makeStore();
  const session = makeSession('default', {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const root = mkdtempForTestSync('agent-device-foreign-upload-');
  const appPath = path.join(root, 'Sample.apk');
  fs.writeFileSync(appPath, 'placeholder');
  const uploadedArtifactId = trackUploadedArtifact({
    artifactPath: appPath,
    tempDir: root,
    tenantId: 'tenant-a',
  });

  await expect(
    handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: session.name,
        command: 'install',
        positionals: ['/client/Sample.apk'],
        flags: {},
        meta: { uploadedArtifactId, tenantId: 'tenant-b' },
      },
      sessionName: session.name,
      logPath: '/tmp/daemon.log',
      sessionStore: store,
      invoke,
    }),
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(fs.existsSync(appPath)).toBe(true);
  expect(prepareUploadedArtifact(uploadedArtifactId, 'tenant-a')).toBe(appPath);
  expect(mockDeployAppRuntime).not.toHaveBeenCalled();
});

test('HarmonyOS reinstall updates the active session identity from the runtime result', async () => {
  const store = makeStore();
  const session = makeSession('default', {
    platform: 'harmonyos',
    id: '127.0.0.1:5555',
    name: 'emulator',
    kind: 'emulator',
    booted: true,
  });
  store.publish(session.name, session);
  const root = mkdtempForTestSync('agent-device-harmony-reinstall-');
  const appPath = path.join(root, 'Sample.hap');
  fs.writeFileSync(appPath, 'placeholder');
  mockDeployAppRuntime.mockResolvedValue({ packageName: 'com.example.application' });

  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: session.name,
      command: 'reinstall',
      positionals: ['com.example.application', appPath],
      flags: {},
    },
    sessionName: session.name,
    logPath: '/tmp/daemon.log',
    sessionStore: store,
    invoke,
  });

  expect(response?.ok).toBe(true);
  expect(store.get(session.name)).toMatchObject({
    appBundleId: 'com.example.application',
    appName: 'com.example.application',
  });
});

test.each(['rebuild', 'retire'] as const)(
  'held HarmonyOS deployment patches only its admitted lifetime across %s',
  async (transition) => {
    const store = makeStore();
    const address = 'cwd:held-harmony-deploy:default';
    const session = makeSession('default', {
      platform: 'harmonyos',
      id: '127.0.0.1:5555',
      name: 'Emulator',
      kind: 'emulator',
      booted: true,
    });
    const ref = store.publish(address, session);
    const appPath = path.join(mkdtempForTestSync('held-deploy-'), 'Sample.hap');
    fs.writeFileSync(appPath, 'placeholder');
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockDeployAppRuntime.mockImplementationOnce(async () => {
      start();
      await released;
      return { packageName: 'com.example.updated' };
    });
    const running = handleSessionCommands({
      host: createTestHostEnvironment(),
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: 'default',
        command: 'reinstall',
        positionals: ['com.example.updated', appPath],
        flags: {},
      },
      sessionName: address,
      sessionStore: store,
      logPath: '/tmp/daemon.log',
      invoke,
    });
    await started;
    let current = session;
    if (transition === 'rebuild')
      current = store.update(ref, {
        actions: [],
        trace: {
          outPath: '/latest.trace',
          startedAt: 1,
          owner: { tenantId: undefined, leaseVerifier: null },
        },
      });
    else {
      store.retire(ref);
      current = store.publish(address, makeSession('default', session.device)).session;
    }
    release();
    if (transition === 'rebuild') {
      expect(await running).toMatchObject({ ok: true });
      expect(store.requireCurrent(ref).trace).toEqual(current.trace);
      expect(store.requireCurrent(ref).appBundleId).toBe('com.example.updated');
      expect(current.actions.map((action) => action.command)).toEqual(['reinstall']);
      expect(session.actions).toEqual([]);
    } else {
      await expect(running).rejects.toMatchObject({
        details: { reason: 'session_lifetime_ended' },
      });
      expect(store.get(address)).toBe(current);
      expect(current.appBundleId).toBeUndefined();
      expect(current.actions).toEqual([]);
    }
  },
);
