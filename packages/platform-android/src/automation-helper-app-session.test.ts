import { afterEach, expect, test } from 'vitest';
import { once } from 'node:events';
import type { Server } from 'node:net';
import { openAndroidApp } from './app-lifecycle.ts';
import { withAndroidAdbProvider } from './adb-executor.ts';
import { readAndroidFillTargetBeforeMutation } from './fill-verification.ts';
import { resetAndroidSnapshotHelperSessions } from './snapshot-helper-session-lifecycle.ts';
import {
  createPersistentSnapshotHelperProvider,
  type FakeAndroidProcess,
} from './__tests__/snapshot-helper-session.fixtures.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT as artifact } from './__tests__/test-utils/android-snapshot-helper.ts';
import { ANDROID_EMULATOR as device } from './__tests__/test-utils/device-fixtures.ts';
import { fakeActivityQuery } from './__tests__/test-utils/fake-adb.ts';
afterEach(resetAndroidSnapshotHelperSessions);

test.each(['advertised', 'unsupported', 'ended', 'non-native-name'] as const)(
  'app open through an %s session uses exactly one launch transport',
  async (mode) => {
    const calls: (readonly string[])[] = [],
      requests: string[] = [],
      processes: FakeAndroidProcess[] = [];
    const pkg = mode === 'non-native-name' ? '_com.example.app' : 'com.example.app';
    const provider = createPersistentSnapshotHelperProvider({
      calls,
      processes,
      spawnArgs: [],
      sessionRequests: requests,
      sessionCommands:
        mode === 'unsupported' ? ['snapshot-immediate'] : ['snapshot-immediate', 'app'],
      sessionCommand: (command) =>
        command.startsWith('app ')
          ? {
              launchOutputBase64: Buffer.from(
                `Status: ok\nActivity: ${pkg}/.MainActivity\n`,
              ).toString('base64'),
            }
          : undefined,
    });
    const exec = provider.exec;
    await withAndroidAdbProvider(
      {
        ...provider,
        snapshotHelperArtifact: artifact,
        exec: async (args, options) => {
          if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'start') {
            calls.push(args);
            return {
              stdout: `Status: ok\nActivity: ${pkg}/.MainActivity\n`,
              stderr: '',
              exitCode: 0,
            };
          }
          const query = fakeActivityQuery(args);
          if (query) return { stdout: query, stderr: '', exitCode: 0 };
          return await exec(args, options);
        },
      },
      { serial: device.id },
      async () => {
        await readAndroidFillTargetBeforeMutation(device, 10, 10, {
          helperSessionScope: 'daemon-session',
        });
        if (mode === 'ended') {
          const exited = once(processes[0]!, 'close');
          processes[0]!.kill();
          await exited;
        }
        await expect(openAndroidApp(device, ` ${pkg} `)).resolves.toEqual({
          launchedAppBundleId: pkg,
        });
      },
    );
    const appRequests = requests.filter((request) => request.startsWith('app '));
    expect(appRequests).toHaveLength(mode === 'advertised' ? 1 : 0);
    expect(
      calls.filter((args) => args[0] === 'shell' && args[1] === 'am' && args[2] === 'start'),
    ).toHaveLength(mode === 'advertised' ? 0 : 1);
    if (mode === 'advertised')
      expect(JSON.parse(Buffer.from(appRequests[0]!.split(' ')[2]!, 'base64').toString())).toEqual({
        kind: 'open',
        packageName: pkg,
      });
    if (mode === 'ended')
      expect(calls.some((args) => args[0] === 'forward' && args[1] === '--remove')).toBe(true);
  },
);

test.each(['before', 'during'])(
  'cancel %s an advertised helper launch without an adb retry',
  async (phase) => {
    const controller = new AbortController();
    const canceled = new DOMException('Canceled', 'AbortError');
    const calls: (readonly string[])[] = [];
    const sessionRequests: string[] = [];
    const servers: Server[] = [];
    const provider = createPersistentSnapshotHelperProvider({
      calls,
      processes: [],
      spawnArgs: [],
      sessionRequests,
      servers,
      sessionCommands: ['snapshot-immediate', 'app'],
      sessionCommand: (command) => {
        if (!command.startsWith('app ')) return undefined;
        controller.abort(canceled);
        return { launchOutputBase64: Buffer.from('Status: ok').toString('base64') };
      },
    });
    await withAndroidAdbProvider(
      { ...provider, snapshotHelperArtifact: artifact },
      { serial: device.id },
      async () => {
        await readAndroidFillTargetBeforeMutation(device, 10, 10, {
          helperSessionScope: 'daemon-session',
        });
        if (phase === 'before') controller.abort(canceled);
        else {
          // Canceling a sent command can reset the fixture's connection as it writes the answer.
          servers[0]!.once('connection', (socket) => {
            socket.once('error', (error: NodeJS.ErrnoException) =>
              expect(error.code).toBe('ECONNRESET'),
            );
          });
        }
        const launch = openAndroidApp(device, 'com.example.app', { signal: controller.signal });
        if (phase === 'before') await expect(launch).rejects.toBe(canceled);
        else
          await expect(launch).rejects.toMatchObject({
            code: 'COMMAND_FAILED',
            cause: canceled,
            details: { dispatched: 'unknown' },
          });
      },
    );
    expect(sessionRequests.filter((request) => request.startsWith('app '))).toHaveLength(
      phase === 'before' ? 0 : 1,
    );
    expect(calls.some((args) => args[1] === 'am' && args[2] === 'start')).toBe(false);
  },
);
