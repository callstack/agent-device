// A ready session of the selected build on the command's own route serves it with no install check.
// Every other command, and every launch, still checks.
import assert from 'node:assert/strict';
import type net from 'node:net';
import { afterEach, beforeEach, test } from 'vitest';
import './test-utils/android-host-test-setup.ts';
import { ANDROID_EMULATOR as device } from './test-utils/device-fixtures.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT as artifact,
  newerHelper,
  trustedInstalledSnapshotHelperResult,
} from './test-utils/android-snapshot-helper.ts';
import { withAndroidAdbProvider, type AndroidAdbProvider } from '../adb-executor.ts';
import { prepareAndroidAutomationHelper } from '../automation-helper-artifact.ts';
import { pressAndroid } from '../input-actions.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import { captureAndroidUiHierarchy } from '../snapshot.ts';
import { executeAndroidTouchHelperDoubleTap } from '../touch-helper.ts';
import {
  createPersistentSnapshotHelperProvider,
  FakeAndroidProcess,
} from './snapshot-helper-session.fixtures.ts';
import { androidTouchHelperResultRecord } from './touch-helper.fixtures.ts';

beforeEach(async () => {
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});
afterEach(resetAndroidSnapshotHelperSessions);

async function warmRoute() {
  const calls: string[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const processes: FakeAndroidProcess[] = [];
  const servers: net.Server[] = [];
  const inputs: unknown[] = [];
  const base = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs,
    processes,
    servers,
    sessionCommands: ['input', 'gesture', 'snapshot-immediate'],
    sessionInput: (input) => inputs.push(input),
    sessionCommand: (command) =>
      command.startsWith('gesture') ? { kind: 'doubleTap', injectedEvents: '4' } : undefined,
  });
  const provider: AndroidAdbProvider = {
    ...base,
    snapshotHelperArtifact: artifact,
    exec: async (args, options) => {
      calls.push(args.join(' '));
      if (args.join(' ').startsWith('shell input ')) return { exitCode: 0, stdout: '', stderr: '' };
      if (args[0] === 'install') return { exitCode: 0, stdout: 'Success', stderr: '' };
      if (args.includes('instrument')) {
        return {
          exitCode: 0,
          stdout: androidTouchHelperResultRecord({
            ok: 'true',
            kind: 'doubleTap',
            injectedEvents: '4',
          }),
          stderr: '',
        };
      }
      return trustedInstalledSnapshotHelperResult(args) ?? (await base.exec(args, options));
    },
  };
  const run = <T>(command: () => Promise<T>, using = provider) =>
    withAndroidAdbProvider(using, { serial: device.id }, command);
  const capture = () => captureAndroidUiHierarchy(device, { helperSessionScope: 'daemon-session' });
  await run(capture);
  assert.equal(spawnArgs.length, 1);
  calls.length = 0;
  return { provider, calls, spawnArgs, processes, servers, inputs, run, capture };
}

const checks = (calls: readonly string[]) =>
  calls.filter((call) => call === `shell pm path ${artifact.manifest.packageName}`).length;

test('a ready session serves a capture, a press and a gesture with no install check', async () => {
  const route = await warmRoute();

  await route.run(route.capture);
  await route.run(() => pressAndroid(device, 10, 20));
  const gesture = await route.run(() => executeAndroidTouchHelperDoubleTap(device, 10, 20));

  assert.equal(checks(route.calls), 0);
  assert.equal(route.inputs.length, 1);
  assert.equal(gesture.helperTransport, 'persistent-session');
  assert.equal(gesture.installReason, 'current');
  assert.equal(route.spawnArgs.length, 1);
});

test('a session whose process exited vouches for nothing: the next capture checks and relaunches', async () => {
  const route = await warmRoute();
  route.processes[0]!.emitExit(137, null);

  await route.run(route.capture);

  assert.ok(checks(route.calls) >= 1);
  assert.equal(route.spawnArgs.length, 2);
});

test('a gesture the session never received checks the install before its one-shot launch', async () => {
  const route = await warmRoute();
  // The helper is gone, and the host has not seen its process exit yet.
  await new Promise((resolve) => route.servers[0]!.close(resolve));

  const gesture = await route.run(() => executeAndroidTouchHelperDoubleTap(device, 10, 20));

  assert.equal(gesture.helperTransport, 'instrumentation');
  const check = route.calls.findIndex((call) => call.includes('pm path'));
  const launch = route.calls.findIndex((call) => call.includes('am instrument'));
  assert.ok(check >= 0 && check < launch, route.calls.join('\n'));
});

test('a ready session of another build does not vouch for the selected one', async () => {
  const route = await warmRoute();

  const newer = { ...route.provider, snapshotHelperArtifact: newerHelper };
  await route.run(() => pressAndroid(device, 10, 20), newer);
  assert.equal(route.inputs.length, 0);
  await route.run(route.capture, newer).catch(() => undefined);

  assert.ok(route.calls.some((call) => call.startsWith('install ')));
});

test('a command that runs the package itself checks it even while a session is ready', async () => {
  const route = await warmRoute();

  await route.run(() => prepareAndroidAutomationHelper(device));

  assert.ok(checks(route.calls) >= 1);
});

test('a capture the session never received leaves the next capture free to start a session', async () => {
  const route = await warmRoute();
  // The helper is gone, and the host has not seen its process exit yet.
  await new Promise((resolve) => route.servers[0]!.close(resolve));

  await route.run(route.capture).catch(() => undefined);
  await route.run(route.capture).catch(() => undefined);

  assert.equal(route.spawnArgs.length, 2);
});

test('a new session whose first capture is refused backs off instead of starting again', async () => {
  const servers: net.Server[] = [];
  const spawnArgs: (readonly string[])[] = [];
  const base = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs,
    processes: [],
    servers,
  });
  const provider: AndroidAdbProvider = {
    ...base,
    snapshotHelperArtifact: artifact,
    exec: async (args, options) =>
      trustedInstalledSnapshotHelperResult(args) ?? (await base.exec(args, options)),
    // The helper reports ready, but nothing listens on this host, as with a remote adb server.
    spawn: (args, options) => {
      const child = base.spawn!(args, options);
      const server = servers.at(-1)!;
      server.once('listening', () => server.close());
      return child;
    },
  };
  const capture = () =>
    withAndroidAdbProvider(provider, { serial: device.id }, () =>
      captureAndroidUiHierarchy(device, { helperSessionScope: 'daemon-session' }),
    );

  await capture().catch(() => undefined);
  assert.equal(spawnArgs.length, 1);
  await capture().catch(() => undefined);

  assert.equal(spawnArgs.length, 1);
});

test('a build in its start backoff replaces the ready session of another build one-shot', async () => {
  const route = await warmRoute();
  const newer = { ...route.provider, snapshotHelperArtifact: newerHelper };
  const failing: AndroidAdbProvider = {
    ...newer,
    spawn: () => {
      const child = new FakeAndroidProcess();
      setImmediate(() => child.emitExit(1, null));
      return child;
    },
  };
  await route.run(route.capture, failing).catch(() => undefined);
  await route.run(route.capture);
  const starts = route.spawnArgs.length;
  route.calls.length = 0;

  await route.run(route.capture, newer).catch(() => undefined);

  assert.equal(route.spawnArgs.length, starts);
  assert.ok(route.calls.some((call) => call.includes('am instrument')));
});
