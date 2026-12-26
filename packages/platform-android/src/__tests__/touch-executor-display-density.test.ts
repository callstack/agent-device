import { afterEach, expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import './test-utils/android-host-test-setup.ts';
import { withAndroidAdbProvider } from '../adb-provider-scope.ts';
import { planAndroidAutomationHelper } from '../automation-helper-artifact.ts';
import { getAndroidSnapshotHelperSessionDeviceKey } from '../snapshot-helper-retirement.ts';
import {
  getLiveAndroidSnapshotHelperSession,
  resetAndroidSnapshotHelperSessions,
} from '../snapshot-helper-session-lifecycle.ts';
import { snapshotAndroid } from '../snapshot.ts';
import { parseAndroidWmDensity, readAndroidDisplayDensity } from '../touch-executor.ts';
import { createPersistentSnapshotHelperProvider } from './snapshot-helper-session.fixtures.ts';
import { ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT } from './test-utils/android-snapshot-helper.ts';

vi.mock('../automation-helper-artifact.ts', { spy: true });

afterEach(resetAndroidSnapshotHelperSessions);

const device: DeviceInfo = {
  platform: 'android',
  target: 'mobile',
  id: 'emulator-density',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

test('wm density reads the override ahead of the physical density', () => {
  expect(parseAndroidWmDensity('Physical density: 420\nOverride density: 300\n')).toBe(300 / 160);
  expect(parseAndroidWmDensity('Physical density: 420\n')).toBe(2.625);
  expect(parseAndroidWmDensity('')).toBeUndefined();
  expect(parseAndroidWmDensity('Physical density: 0\n')).toBeUndefined();
});

test.each([
  { exitCode: 0, stdout: 'Physical density: 480\n', pixelDensity: 3 },
  { exitCode: 1, stdout: 'error: device offline', pixelDensity: undefined },
])(
  'the read goes through the adb route in scope, bounded: exit $exitCode',
  async ({ exitCode, stdout, pixelDensity }) => {
    const calls: Array<{ args: readonly string[]; timeoutMs?: number }> = [];
    const provider = {
      exec: async (args: readonly string[], options?: { timeoutMs?: number }) => {
        calls.push({ args, timeoutMs: options?.timeoutMs });
        return { exitCode, stdout, stderr: '' };
      },
    };

    const read = await withAndroidAdbProvider(provider, { serial: device.id }, async () =>
      readAndroidDisplayDensity(device),
    );

    expect(read).toBe(pixelDensity);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args.join(' ')).toContain('wm density');
    expect(calls[0]?.timeoutMs).toBe(5_000);
  },
);

async function readTwiceWithLiveHelper(
  sessionCommands: string[],
  answer: (read: number) => Record<string, string>,
  { signal, failPlan }: { signal?: AbortSignal; failPlan?: () => never } = {},
) {
  const adbReads: string[] = [];
  const sessionRequests: string[] = [];
  let reads = 0;
  let sessionStopped = false;
  const helper = createPersistentSnapshotHelperProvider({
    calls: [],
    spawnArgs: [],
    processes: [],
    sessionRequests,
    sessionCommands,
    sessionCommand: (command) => (command.startsWith('density ') ? answer(++reads) : undefined),
  });
  const provider = {
    ...helper,
    snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    exec: async (...[args, options]: Parameters<typeof helper.exec>) => {
      if (!args.join(' ').includes('wm density')) return await helper.exec(args, options);
      adbReads.push(args.join(' '));
      return { exitCode: 0, stdout: 'Physical density: 480\n', stderr: '' };
    },
  };
  const densities = await withAndroidAdbProvider(provider, { serial: device.id }, async () => {
    await snapshotAndroid(device, { helperSessionScope: 'daemon-session' });
    if (failPlan) vi.mocked(planAndroidAutomationHelper).mockImplementationOnce(failPlan);
    const read = () => readAndroidDisplayDensity(device, signal).catch((error: unknown) => error);
    const results = [await read(), await read()];
    const deviceKey = getAndroidSnapshotHelperSessionDeviceKey(device);
    sessionStopped = (await getLiveAndroidSnapshotHelperSession(deviceKey)) === undefined;
    return results;
  });
  const helperReads = sessionRequests.filter((request) => request.startsWith('density ')).length;
  const quitRequested = sessionRequests.some((request) => request.startsWith('quit '));
  return { densities, adbReads: adbReads.length, helperReads, sessionStopped, quitRequested };
}

test('a live helper answers each read afresh, so a density change reaches the next one', async () => {
  const result = await readTwiceWithLiveHelper(['density', 'snapshot-immediate'], (read) => ({
    densityDpi: read === 1 ? '420' : '320',
  }));
  expect(result).toEqual({
    densities: [2.625, 2],
    adbReads: 0,
    helperReads: 2,
    sessionStopped: false,
    quitRequested: false,
  });
});

const offered = ['density', 'snapshot-immediate'];

test.each([
  { helper: 'does not offer the read', commands: ['snapshot-immediate'], helperReads: 0 },
  { helper: 'cannot read its display', helperReads: 2 },
  {
    helper: 'answers ok=false',
    answer: { ok: 'false', errorType: 'java.lang.IllegalStateException' },
    helperReads: 1,
    sessionStopped: true,
  },
  {
    helper: 'has an artifact the host can no longer read',
    failPlan: () => {
      throw new Error('The helper artifact could not be read');
    },
    helperReads: 0,
    sessionStopped: true,
  },
])(
  'adb answers without a graceful quit when a live helper $helper',
  async ({ commands = offered, answer = {}, failPlan, helperReads, sessionStopped = false }) => {
    const result = await readTwiceWithLiveHelper(commands, () => answer, { failPlan });
    expect(result).toEqual({
      densities: [3, 3],
      adbReads: 2,
      helperReads,
      sessionStopped,
      quitRequested: false,
    });
  },
);

test('a read the caller cancels rejects without an adb read and keeps the session', async () => {
  const controller = new AbortController();
  const canceled = new Error('canceled by the caller');
  const result = await readTwiceWithLiveHelper(offered, () => ({}), {
    signal: controller.signal,
    failPlan: () => {
      controller.abort(canceled);
      throw canceled;
    },
  });
  expect(result).toEqual({
    densities: [canceled, canceled],
    adbReads: 0,
    helperReads: 0,
    sessionStopped: false,
    quitRequested: false,
  });
});
