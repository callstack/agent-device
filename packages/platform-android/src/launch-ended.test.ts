import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { withFakeAdb } from './__tests__/test-utils/fake-adb.ts';
import {
  HELD_CRASH,
  exitAnswer,
  exitRecord,
  processAnswer,
  processRecord,
  type ExitAnswer,
  type ExitRecord,
} from './launch-ended.fixtures.ts';
import { readAndroidLaunchEnd } from './launch-ended.ts';

/** `ApplicationExitInfo.dump` of android-11.0.0_r1. */
const ANDROID_11_RECORD = `          timestamp=2026-01-02 09:00:08.500
          pid=4242
          realUid=10271
          packageUid=10271
          definingUid=10271
          user=0
          process=com.example.app
          reason=4 (APP CRASH(EXCEPTION))
          status=0
          importance=100
          pss=0.00
          rss=0.00
          description=crash
          state=empty
          trace=null
`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

type Read = { stdout: string; tookMs?: number };

/** Answers the reads of a launch that started at 09:00:07 on the device, three seconds ago. */
async function launchEnd(
  exits: readonly Read[],
  processes: Read = { stdout: processAnswer(processRecord()) },
): Promise<{ end: 'exited' | 'crash-dialog' | undefined; timeouts: (number | undefined)[] }> {
  const timeouts: (number | undefined)[] = [];
  const end = await withFakeAdb(
    (args, options) => {
      const exitReads = timeouts.push(options?.timeoutMs);
      const read = args.join(' ').includes('activity processes') ? processes : exits[exitReads - 1];
      vi.advanceTimersByTime(read?.tookMs ?? 0);
      return read?.stdout ?? new Error('Unexpected read');
    },
    async ({ device }) => {
      const launch = { packageName: 'com.example.app', launchedAtMs: performance.now() - 3_000 };
      return await readAndroidLaunchEnd(device, launch, new AbortController().signal);
    },
  );
  return { end, timeouts };
}

const recoverable = exitRecord({ reason: '5 (APP CRASH(NATIVE))' }).replace(
  'description=crash',
  'description=recoverable_crash',
);
const crashed = (change: Partial<ExitRecord>) => [exitRecord(change)];

test.each<[string, ExitAnswer]>([
  ['a crash', {}],
  ['a crash on Android 11', { records: [ANDROID_11_RECORD] }],
  ['a crash after a recoverable fault', { records: [recoverable, exitRecord()] }],
  ['an exit by the app', { records: crashed({ reason: '1 (EXIT_SELF)' }) }],
  ['a crash of an app with a custom process name', { records: crashed({ process: 'app.main' }) }],
  [
    'a crash next to a record of another user',
    { records: [...crashed({ user: 10, reason: '10 (USER REQUESTED)' }), exitRecord()] },
  ],
])('%s ends the launch', async (_label, state) => {
  const { end, timeouts } = await launchEnd([{ stdout: exitAnswer(state) }]);
  expect(end).toBe('exited');
  expect(timeouts).toHaveLength(1);
});

test.each<[string, ExitAnswer]>([
  ['an app that never started', { records: [] }],
  ['the force-stop of a relaunch', { records: crashed({ reason: '10 (USER REQUESTED)' }) }],
  ['a crash before this launch', { records: crashed({ at: '2026-01-02 09:00:06.400' }) }],
  ['a record from the future', { records: crashed({ at: '2026-01-02 09:00:10.001' }) }],
  ['a crash of another user', { records: crashed({ user: 10 }) }],
  ['a recoverable native fault', { records: [recoverable] }],
  ['a crash next to another live process', { alive: '10271 4242\n10271 4300' }],
  ['an app that restarted', { alive: '10271 4300' }],
  ['an incomplete record', { records: ['          timestamp=2026-01-02 09:00:08.500\n'] }],
])('%s does not end the launch', async (_label, state) => {
  const { end, timeouts } = await launchEnd([{ stdout: exitAnswer(state) }]);
  expect(end).toBeUndefined();
  expect(timeouts).toHaveLength(1);
});

test('a partial read or a process list without init proves nothing', async () => {
  for (const part of ['@end\n', '    0     1\n']) {
    const { end } = await launchEnd([{ stdout: exitAnswer().replace(part, '') }]);
    expect(end).toBeUndefined();
  }
});

const service = 'com.example.app:push';
const android11 = processRecord().replace(' mCrashing=', 'mDebugging=false mCrashing=');

test.each<[string, string[], 'crash-dialog' | undefined]>([
  ['the crash dialog of the main process ends the launch', [processRecord()], 'crash-dialog'],
  ['the crash dialog on Android 11 ends the launch', [android11], 'crash-dialog'],
  [
    'the dialog ends it next to a process of another user',
    [processRecord(), processRecord({ pid: 4300, user: 10, dialog: '' })],
    'crash-dialog',
  ],
  ['a live process without a dialog does not', [processRecord({ dialog: '' })], undefined],
  ['a dialog of another process does not', [processRecord({ pid: 4300 })], undefined],
  ['a dialog of a service process does not', [processRecord({ name: service })], undefined],
  [
    'a dialog class of the app does not',
    [processRecord({ dialog: 'com.example.app.AppErrorDialog' })],
    undefined,
  ],
  [
    'the dialog next to a process that started since does not',
    [processRecord(), processRecord({ pid: 4300, name: service, dialog: '' })],
    undefined,
  ],
  [
    'the dialog next to an isolated process does not',
    [processRecord(), processRecord({ pid: 4300, name: service, uid: 99_000, dialog: '' })],
    undefined,
  ],
  [
    'the dialog next to a record that names no user does not',
    [processRecord(), processRecord({ pid: 4300, dialog: '' }).replace(/ +user #.*\n/, '')],
    undefined,
  ],
])('after a crash, %s', async (_label, records, expected) => {
  const processes = { stdout: processAnswer(...records) };
  const { end, timeouts } = await launchEnd([{ stdout: HELD_CRASH }], processes);
  expect(end).toBe(expected);
  expect(timeouts).toEqual([3_000, 3_000]);
});

// The first read takes 0.5 s and dates the crash 3.2 s back, so the crash can be older or younger
// than the launch, which is 3 s old when that read starts and 3.5 s old when it ends.
const undecided = (change: Partial<ExitRecord> = {}, alive = ''): Read => ({
  stdout: exitAnswer({
    records: [exitRecord({ at: '2026-01-02 09:00:06.800', ...change })],
    alive,
  }),
  tookMs: 500,
});

test('a slow read that cannot date a crash is repeated', async () => {
  const { end, timeouts } = await launchEnd([undecided(), { stdout: undecided().stdout }]);
  expect(end).toBe('exited');
  expect(timeouts).toEqual([3_000, 2_500]);
});

test('another exit in a repeated read does not date the first one', async () => {
  const other = exitRecord({ pid: 4300, reason: '1 (EXIT_SELF)' });
  const { end, timeouts } = await launchEnd([
    undecided(),
    { stdout: exitAnswer({ records: [other, exitRecord({ at: '2026-01-02 09:00:06.800' })] }) },
  ]);
  expect(end).toBeUndefined();
  expect(timeouts).toHaveLength(2);
});

test.each([
  ['another live process', undecided({}, '10271 4300')],
  [
    'a live process after an exit that is not a crash',
    undecided({ reason: '6 (ANR)' }, '10271 4242'),
  ],
])('%s rejects an undated exit without another read', async (_label, read) => {
  const { end, timeouts } = await launchEnd([read]);
  expect(end).toBeUndefined();
  expect(timeouts).toHaveLength(1);
});

test('no read runs without a time limit when the last millisecond passes between two reads', async () => {
  let now = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now++);
  const slow: Read = {
    get stdout() {
      now = 2_999;
      return HELD_CRASH;
    },
  };
  const { timeouts } = await launchEnd([slow]);
  clock.mockRestore();
  // A shell timeout of zero is no limit.
  expect(timeouts).not.toContain(0);
});
