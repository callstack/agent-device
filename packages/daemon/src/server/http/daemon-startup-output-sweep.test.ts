import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import type { ResourceDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  isProcessZombie,
  readCurrentOwnerIdentity,
  readProcessStartTime,
} from '@agent-device/host-kit/process';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import {
  createTestHostEnvironment,
  mkdtempForTestSync,
  publishDaemonRegistration,
} from '@agent-device/test-kit';
import { daemonRuntimeDepsFixture } from '../../__tests__/support/daemon-runtime-deps-fixture.ts';
import { reserveFileOutput } from '../../resources/artifact-tracking.ts';
import { startDaemonRuntime, type DaemonRuntimeOptions } from './daemon-runtime.ts';
import { sweepReservedOutputs } from './daemon-startup-output-sweep.ts';

const listening = vi.hoisted(() => ({ observe: () => {} }));
vi.mock('./server-startup.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./server-startup.ts')>();
  return {
    ...actual,
    openDaemonServers: async (...args: Parameters<typeof actual.openDaemonServers>) => {
      listening.observe();
      return await actual.openDaemonServers(...args);
    },
  };
});

afterEach(() => {
  listening.observe = () => {};
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const producer = { lifetimeId: 'lifetime', tenantId: undefined, leaseVerifier: null };

/** A killed daemon that its parent has not reaped. */
async function readZombieIdentity() {
  // The child outlives the `exec`: a shell that sees it exit first reaps it, leaving no zombie.
  const parent = spawn('/bin/sh', ['-c', 'sleep 1 & echo $!; exec sleep 30']);
  onTestFinished(() => void parent.kill('SIGKILL'));
  const pid = Number(String((await once(parent.stdout, 'data'))[0]));
  await vi.waitFor(() => expect(isProcessZombie(pid)).toBe(true), { timeout: 10_000 });
  const startTime = readProcessStartTime(pid);
  expect(startTime).not.toBeNull();
  return { pid, startTime };
}

/** One daemon's state directory. A second `start` is the next daemon after a kill: no cleanup ran. */
function daemonState() {
  const stateDir = mkdtempForTestSync('daemon-output-sweep-');
  return {
    stateDir,
    start: () => {
      const runtime = createRuntimeStateHandle();
      onTestFinished(() => runtime.dispose());
      const diagnostics: ResourceDiagnostic[] = [];
      runtime.run(() =>
        sweepReservedOutputs(resolveDaemonPaths(stateDir), (entry) => diagnostics.push(entry)),
      );
      const reserve = () => {
        const { path: file } = runtime.run(() =>
          reserveFileOutput('screenshot', 'a.png', producer),
        );
        fs.writeFileSync(file, 'image');
        return file;
      };
      return { diagnostics, reserve };
    },
  };
}

function startRuntime(stateDir: string, options: Partial<DaemonRuntimeOptions> = {}) {
  return startDaemonRuntime({
    host: createTestHostEnvironment({
      env: {
        ...process.env,
        AGENT_DEVICE_STATE_DIR: stateDir,
        AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
        AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
      },
    }),
    stderr: { write: () => {} },
    stdout: { write: () => {} },
    composeDeps: daemonRuntimeDepsFixture(),
    ...options,
  });
}

const present = (files: string[]) => files.filter((file) => fs.existsSync(file));

test.skipIf(process.platform === 'win32')(
  'a start removes only the reserved outputs of its own state directory',
  () => {
    const state = daemonState();
    const killed = state.start();
    const unread = killed.reserve();
    const empty = killed.reserve();
    fs.unlinkSync(empty);
    const other = daemonState().start().reserve();
    const backup = `${path.dirname(unread)}-backup`;
    fs.mkdirSync(backup);
    onTestFinished(() => fs.rmdirSync(backup));
    const recording = path.join(state.stateDir, 'sessions', 'demo', 'recording.mp4');
    fs.mkdirSync(path.dirname(recording), { recursive: true });
    fs.writeFileSync(recording, 'video');

    expect(state.start().diagnostics).toEqual([]);
    expect(present([path.dirname(unread), path.dirname(empty)])).toEqual([]);
    expect(present([other, backup, recording])).toEqual([other, backup, recording]);
  },
);

test.skipIf(process.platform === 'win32')(
  'a folder that holds more than one reserved file, or is a link, is kept and reported',
  () => {
    const state = daemonState();
    const killed = state.start();
    const [extended, nested, linked] = [killed.reserve(), killed.reserve(), killed.reserve()];
    fs.writeFileSync(path.join(path.dirname(extended!), 'notes.txt'), 'user');
    fs.unlinkSync(nested!);
    fs.mkdirSync(nested!);
    const target = `${path.dirname(linked!)}-target`;
    fs.renameSync(path.dirname(linked!), target);
    fs.symlinkSync(target, path.dirname(linked!));
    onTestFinished(() => fs.rmSync(target, { recursive: true }));
    onTestFinished(() => fs.unlinkSync(path.dirname(linked!)));

    const { diagnostics } = state.start();
    expect(diagnostics.map(({ resourcePath }) => resourcePath).sort()).toEqual(
      [extended, nested, linked].map((file) => path.dirname(file!)).sort(),
    );
    expect(present([extended!, nested!, linked!])).toHaveLength(3);
  },
);

test.skipIf(process.platform === 'win32').each([
  ['the system', 0, false],
  ['a user', 501, true],
])('when %s (uid %i) linked the temporary directory, outputs kept: %s', (_name, uid, kept) => {
  const state = daemonState();
  const volume = mkdtempForTestSync('daemon-output-volume-');
  const link = path.join(state.stateDir, 'tmp');
  fs.symlinkSync(volume, link);
  vi.stubEnv('TMPDIR', link);
  const lstat = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: string) =>
    file === link ? Object.assign(lstat(file), { uid }) : lstat(file)) as typeof fs.lstatSync);
  const unread = state.start().reserve();

  expect(state.start().diagnostics).toMatchObject(
    kept ? [{ phase: 'daemon_output_sweep_failed', resourcePath: link }] : [],
  );
  expect(fs.existsSync(unread)).toBe(kept);
});

test.skipIf(process.platform === 'win32').each([
  ['names a live daemon', () => readCurrentOwnerIdentity(), true],
  ['names a live daemon without a start time', () => ({ pid: process.pid, startTime: null }), true],
  ['names a daemon that ended', () => ({ pid: 999_999_999, startTime: 'ended' }), false],
  ['names a killed daemon that is a zombie', readZombieIdentity, false],
])(
  'a start judges the owner when daemon.json %s',
  { timeout: 20_000 },
  async (_name, readOwner, kept) => {
    const state = daemonState();
    const unread = state.start().reserve();
    const owner = await readOwner();
    publishDaemonRegistration(state.stateDir, owner);

    expect(state.start().diagnostics).toHaveLength(kept ? 1 : 0);
    expect(fs.existsSync(unread)).toBe(kept);
  },
);

test.skipIf(process.platform === 'win32')(
  'a daemon sweeps before it listens, and starts when an output cannot be removed',
  async () => {
    const state = daemonState();
    const killed = state.start();
    const unread = killed.reserve();
    const blocked = killed.reserve();
    fs.writeFileSync(path.join(path.dirname(blocked), 'notes.txt'), 'user');
    let atListening: string[] | undefined;
    listening.observe = () => {
      atListening = present([unread, blocked]);
    };

    const runtime = await startRuntime(state.stateDir);
    expect(runtime.httpPort).toBeTypeOf('number');
    await runtime.close();

    expect(atListening).toEqual([blocked]);
    expect(fs.readFileSync(resolveDaemonPaths(state.stateDir).logPath, 'utf8')).toContain(
      'daemon_output_sweep_failed',
    );
  },
);

test('a daemon that loses its registration while it composes refuses to start and sweeps nothing', async () => {
  const state = daemonState();
  const unread = state.start().reserve();
  const { lockPath } = resolveDaemonPaths(state.stateDir);
  const compose = daemonRuntimeDepsFixture();
  const host = createTestHostEnvironment({ env: { AGENT_DEVICE_STATE_DIR: state.stateDir } });

  await expect(
    startRuntime(state.stateDir, {
      // An attached daemon is the one that holds its registration before it composes.
      bindAttachment: async () =>
        ({
          host,
          session: 'attached',
          generation: 1,
          lease: { leaseId: 'lease', tenantId: 'tenant' },
          assertCurrent: () => 'lease',
          hostedAttachment: {},
          endsAt: Number.POSITIVE_INFINITY,
        }) as never,
      composeDeps: async (input) => {
        const ownerFile = path.join(lockPath, 'owner.json');
        const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as Record<string, unknown>;
        fs.writeFileSync(ownerFile, JSON.stringify({ ...owner, claimToken: 'successor' }));
        return await compose(input);
      },
    }),
  ).rejects.toThrow(/no longer held/);
  expect(fs.existsSync(unread)).toBe(true);
});
