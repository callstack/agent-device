import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { narrowDeviceBinding } from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  acquireDeviceClaim,
  inspectDeviceClaims,
} from '@agent-device/daemon-contracts/device-claims';
import { inertAudioProbeHost } from '@agent-device/host-kit/audio-probe-fixtures';
import { createAndroidRuntimeModule } from '@agent-device/platform-android';
import {
  bindTestCommandHost,
  createTestHostEnvironment,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';
import { handleSessionCommands } from '../../../__tests__/support/handlers/session-command-harness.ts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { makeSession } from '../../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';

bindTestCommandHost();

const device = { platform: 'android', kind: 'simulator', id: 'apksim:d', name: 'd' } as const;
const app = 'dev.example';
const tap = {
  point: { x: 1, y: 1 },
  options: {
    button: 'primary',
    count: 1,
    intervalMs: 0,
    holdMs: 0,
    jitterPx: 0,
    doubleTap: false,
  },
} as const;

/** The control socket of an app that a process outside this daemon launched. */
async function startForeignApp() {
  const home = await fs.realpath(mkdtempForTestSync('a'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('AGENT_DEVICE_CLAIMS_DIR', path.join(home, 'claims'));
  const root = path.join(home, '.apksim', 'run', 'd');
  await fs.mkdir(root, { recursive: true });
  const commands: string[] = [];
  const windows = JSON.stringify({ windows: [{ activity: `${app}/.Main` }] });
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => undefined);
    socket.on('end', () => socket.end());
    socket.on('data', (data) => {
      const command = data.toString().trim();
      commands.push(command);
      const reply = command === 'windows' ? windows : 'pong';
      socket.end(`OK ${reply.length}\n${reply}`);
    });
  });
  server.listen(path.join(root, 'control.sock'));
  await once(server, 'listening');
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    server.close();
    await once(server, 'close');
  });
  return commands;
}

async function androidRuntime() {
  const module = createAndroidRuntimeModule({ bindAdbHost: async () => {} });
  const runtime = await module.loadRuntime({
    processTransports: { resolve: async () => ({ mode: 'local' }) },
    localInteractors: { resolve: async () => ({}) },
    audioProbe: inertAudioProbeHost(),
  } as unknown as PlatformRuntimeHost);
  onTestFinished(async () => await runtime.shutdown());
  return async () =>
    await runtime.bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
}

test.skipIf(process.platform === 'win32')(
  'a close that names the wrong app keeps the attachment for the next close',
  async () => {
    const commands = await startForeignApp();
    const bind = await androidRuntime();
    const session = 'attached';
    const { operations } = await bind();
    await operations.openApplication!({
      target: app,
      positionals: [app],
      appBundleId: app,
      surface: 'app',
      hasExistingSession: false,
      relaunch: false,
      prewarmRunnerBeforeOpen: false,
      enableTestIme: false,
      stateDir: '/state',
      execution: {},
    });
    const sessionStore = makeSessionStore('attached-close-');
    const claim = await acquireDeviceClaim({
      env: process.env,
      device,
      session,
      workspace: process.cwd(),
      stateDir: sessionStore.resolveDaemonStateDir(),
      reconcileOrphanedDeviceClaim: async () => ({ status: 'retained', reason: 'test' }),
    });
    if (claim.status !== 'acquired') throw new Error('expected a device claim');
    sessionStore.publish(session, {
      ...makeSession(session, { device }),
      appBundleId: app,
      deviceClaim: claim.ownership,
    });
    const close = async (...positionals: string[]) =>
      await handleSessionCommands({
        host: createTestHostEnvironment(),
        createCommandSurface: fakeCreateCommandSurface,
        platformServices: daemonPlatformServicesFixture(),
        req: { token: 't', session, command: 'close', positionals, flags: {} },
        sessionName: session,
        logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
        sessionStore,
        invoke: async () => ({ ok: true, data: {} }),
        bindDevice: async (_device, use) => narrowDeviceBinding(await bind(), use),
      });

    await expect(close('dev.other')).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(sessionStore.get(session)).toBeDefined();
    await operations.tapPoint!(tap);

    expect(await close(app)).toMatchObject({ ok: true });
    expect(sessionStore.get(session)).toBeUndefined();
    expect(inspectDeviceClaims({ serial: device.id }, process.env)).toEqual([]);
    expect(commands.filter((command) => !['ping', 'windows'].includes(command))).toEqual([
      'input tap 1 1',
    ]);
  },
);
