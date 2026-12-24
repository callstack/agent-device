import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  bindTestCommandHost,
  createTestHostEnvironment,
  mkdtempForTest,
} from '@agent-device/test-kit';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { withLocalSocket } from '../../../core/daemon-policy.ts';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { handlePullCommand } from '../session-app-deployment.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';

bindTestCommandHost();

const iphone: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  kind: 'device',
  iosPhysicalDeviceBackend: 'coredevice',
  id: 'physical-ios-device-1',
  name: 'iPhone',
  booted: true,
};

const simulator: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  kind: 'simulator',
  id: '11111111-2222-3333-4444-555555555555',
  name: 'iPhone Sim',
  booted: true,
};

function makePullRuntime() {
  const pullAppGroupFile = vi.fn(async (input: { outPath: string }) => {
    await fs.mkdir(path.dirname(input.outPath), { recursive: true });
    await fs.writeFile(input.outPath, '{"ok":true}');
  });
  const inspectFacts: InspectDeviceRuntimeFacts = vi.fn(async () => ({
    operations: {
      pullAppGroupFile: { available: true as const },
    },
  })) as unknown as InspectDeviceRuntimeFacts;
  const bindDevice: BindDeviceRuntime = vi.fn(async () => ({
    owner: undefined,
    operations: { pullAppGroupFile },
  })) as unknown as BindDeviceRuntime;
  return { pullAppGroupFile, inspectFacts, bindDevice };
}

test('remote pull without an active session rejects an explicit device selector', async () => {
  const sessionStore = makeSessionStore('agent-device-pull-remote-unowned-');
  const runtime = makePullRuntime();
  for (const internal of [{ publicNetworkOnly: true as const }, undefined]) {
    const response = await handlePullCommand({
      host: createTestHostEnvironment(),
      platformServices: daemonPlatformServicesFixture(),
      sessionStore,
      sessionName: 'fresh-remote-session',
      inspectFacts: runtime.inspectFacts,
      bindDevice: runtime.bindDevice,
      req: {
        token: 't',
        session: 'fresh-remote-session',
        command: 'pull',
        positionals: ['Library/state.json'],
        flags: {
          udid: iphone.id,
          appGroup: 'group.com.example.shared',
          targetApp: 'com.example.a',
        },
        ...(internal ? { internal } : {}),
      },
    });
    expect(response.ok).toBe(false);
    if (response.ok) return;
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toMatch(/active session holding the target device/i);
  }
  expect(runtime.bindDevice).not.toHaveBeenCalled();
  expect(runtime.pullAppGroupFile).not.toHaveBeenCalled();
});

test('remote pull rejects an explicit selector for a device outside the active session', async () => {
  const sessionStore = makeSessionStore('agent-device-pull-remote-mismatch-');
  sessionStore.publish('sim-session', {
    name: 'sim-session',
    createdAt: Date.now(),
    actions: [],
    appBundleId: 'com.example.a',
    device: simulator,
  });
  const runtime = makePullRuntime();
  const response = await handlePullCommand(
    {
      host: createTestHostEnvironment(),
      platformServices: daemonPlatformServicesFixture(),
      sessionStore,
      sessionName: 'sim-session',
      inspectFacts: runtime.inspectFacts,
      bindDevice: runtime.bindDevice,
      req: {
        token: 't',
        session: 'sim-session',
        command: 'pull',
        positionals: ['Library/state.json'],
        flags: { udid: iphone.id, appGroup: 'group.com.example.shared' },
        internal: { publicNetworkOnly: true },
      },
    },
    sessionStore.lookup('sim-session'),
  );
  expect(response.ok).toBe(false);
  if (response.ok) return;
  expect(response.error.code).toBe('INVALID_ARGS');
  expect(response.error.message).toMatch(/outside the active session/i);
  expect(runtime.bindDevice).not.toHaveBeenCalled();
  expect(runtime.pullAppGroupFile).not.toHaveBeenCalled();
});

test('remote pull succeeds in an active session holding the selected device', async () => {
  const sessionStore = makeSessionStore('agent-device-pull-remote-owned-');
  sessionStore.publish('owned', {
    name: 'owned',
    createdAt: Date.now(),
    actions: [],
    appBundleId: 'com.example.a',
    device: iphone,
  });
  const runtime = makePullRuntime();
  const response = await handlePullCommand(
    {
      host: createTestHostEnvironment(),
      platformServices: daemonPlatformServicesFixture(),
      sessionStore,
      sessionName: 'owned',
      inspectFacts: runtime.inspectFacts,
      bindDevice: runtime.bindDevice,
      req: {
        token: 't',
        session: 'owned',
        command: 'pull',
        positionals: ['Library/state.json'],
        flags: { udid: iphone.id, appGroup: 'group.com.example.shared' },
        internal: { publicNetworkOnly: true },
        meta: { requestId: 'req-remote-pull-1' },
      },
    },
    sessionStore.lookup('owned'),
  );
  expect(response.ok).toBe(true);
  expect(runtime.bindDevice).toHaveBeenCalledOnce();
  expect(runtime.pullAppGroupFile).toHaveBeenCalledWith(
    expect.objectContaining({
      appGroup: 'group.com.example.shared',
      remotePath: 'Library/state.json',
      appBundleId: 'com.example.a',
    }),
  );
});

test('local pull preserves leading whitespace on relative destination and rejects blank destination', async () => {
  const sessionStore = makeSessionStore('agent-device-pull-local-path-');
  const cwd = await mkdtempForTest('agent-device-pull-cwd-');
  sessionStore.publish('local', {
    name: 'local',
    createdAt: Date.now(),
    actions: [],
    appBundleId: 'com.example.a',
    device: iphone,
  });
  const runtime = makePullRuntime();
  await withLocalSocket(async () => {
    const blank = await handlePullCommand(
      {
        host: { ...createTestHostEnvironment(), cwd },
        platformServices: daemonPlatformServicesFixture(),
        sessionStore,
        sessionName: 'local',
        inspectFacts: runtime.inspectFacts,
        bindDevice: runtime.bindDevice,
        req: {
          token: 't',
          session: 'local',
          command: 'pull',
          positionals: ['Library/state.json', '   '],
          flags: { appGroup: 'group.com.example.shared' },
        },
      },
      sessionStore.lookup('local'),
    );
    expect(blank.ok).toBe(false);
    if (!blank.ok) expect(blank.error.code).toBe('INVALID_ARGS');

    const response = await handlePullCommand(
      {
        host: { ...createTestHostEnvironment(), cwd },
        platformServices: daemonPlatformServicesFixture(),
        sessionStore,
        sessionName: 'local',
        inspectFacts: runtime.inspectFacts,
        bindDevice: runtime.bindDevice,
        req: {
          token: 't',
          session: 'local',
          command: 'pull',
          positionals: ['Library/state.json', ' /tmp/state.json'],
          flags: { appGroup: 'group.com.example.shared' },
        },
      },
      sessionStore.lookup('local'),
    );
    expect(response.ok).toBe(true);
    expect(runtime.pullAppGroupFile).toHaveBeenCalledWith(
      expect.objectContaining({
        outPath: path.resolve(cwd, ' /tmp/state.json'),
      }),
    );
  });
});

test('local pull keeps explicit selector access without an active session', async () => {
  const sessionStore = makeSessionStore('agent-device-pull-local-explicit-');
  const cwd = await mkdtempForTest('agent-device-pull-explicit-');
  const runtime = makePullRuntime();
  const resolveSpy = await import('../../../resources/session-device-resolution.ts');
  const spy = vi.spyOn(resolveSpy, 'resolveCommandDevice').mockResolvedValueOnce(iphone);
  try {
    await withLocalSocket(async () => {
      const response = await handlePullCommand({
        host: { ...createTestHostEnvironment(), cwd },
        platformServices: daemonPlatformServicesFixture(),
        sessionStore,
        sessionName: 'unopened',
        inspectFacts: runtime.inspectFacts,
        bindDevice: runtime.bindDevice,
        req: {
          token: 't',
          session: 'unopened',
          command: 'pull',
          positionals: ['Library/state.json', 'out.json'],
          flags: {
            udid: iphone.id,
            appGroup: 'group.com.example.shared',
            targetApp: 'com.example.a',
          },
        },
      });
      expect(response.ok).toBe(true);
      expect(runtime.pullAppGroupFile).toHaveBeenCalledOnce();
    });
  } finally {
    spy.mockRestore();
  }
});
