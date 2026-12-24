import { afterEach, expect, test, vi } from 'vitest';
import { readAndroidLaunchEnded } from './launch-ended.ts';

afterEach(() => {
  vi.useRealTimers();
});

const DEVICE_NOW = '2026-01-02 09:00:10.000';
const CRASHED = { at: '2026-01-02 09:00:08.500', pid: 42, reason: '4 (APP CRASH(EXCEPTION))' };

function exitRecords(
  records: readonly { at: string; pid: number; reason: string; process?: string }[],
): string {
  return records
    .map(
      ({ at, pid, reason, process = 'com.example.app' }, index) =>
        `        ApplicationExitInfo #${index}:\n` +
        `          timestamp=${at} pid=${pid} realUid=10271 packageUid=10271 definingUid=10271 user=0\n` +
        `          process=${process} reason=${reason} subreason=0 (UNKNOWN) status=0\n`,
    )
    .join('');
}

// The launch started 3 s before the read, so on the device at 09:00:07.
test.each([
  ['a crash', true, '', [CRASHED]],
  ['a crash whose dialog keeps the process', true, '42', [CRASHED]],
  ['a native crash', true, '', [{ ...CRASHED, reason: '5 (APP CRASH(NATIVE))' }]],
  ['an exit by the app', true, '', [{ ...CRASHED, reason: '1 (EXIT_SELF)' }]],
  ['the force-stop of a relaunch', false, '', [{ ...CRASHED, reason: '10 (USER REQUESTED)' }]],
  ['a crash before this launch', false, '', [{ ...CRASHED, at: '2026-01-02 09:00:06.900' }]],
  ['an app that restarted itself', false, '43', [CRASHED]],
  ['a crash of a side process', false, '', [{ ...CRASHED, process: 'com.example.app:push' }]],
  ['an app that never started', false, '', []],
] as const)('%s counts as an ended launch: %s', async (_label, ended, pids, records) => {
  vi.useFakeTimers();
  const run = async () => ({
    exitCode: 0,
    stdout: `${DEVICE_NOW}\npids=${pids}\n${exitRecords(records)}`,
  });
  const launch = { packageName: 'com.example.app', launchedAtMs: Date.now() - 3_000 };
  await expect(readAndroidLaunchEnded(run, launch)).resolves.toBe(ended);
});

test.each([
  ['a device without exit records', `${DEVICE_NOW}\npids=\nUnknown activity command: exit-info\n`],
  ['a device without a readable clock', `date: bad format\npids=\n${exitRecords([CRASHED])}`],
  ['an empty answer', ''],
])('%s is no evidence of an ended launch', async (_label, stdout) => {
  const launch = { packageName: 'com.example.app', launchedAtMs: Date.now() - 3_000 };
  await expect(readAndroidLaunchEnded(async () => ({ exitCode: 1, stdout }), launch)).resolves.toBe(
    false,
  );
});
