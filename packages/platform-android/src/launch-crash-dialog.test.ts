import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import './__tests__/test-utils/android-host-test-setup.ts';
import { fakeActivityQuery, withFakeAdb } from './__tests__/test-utils/fake-adb.ts';
import { ANDROID_EMULATOR } from './__tests__/test-utils/device-fixtures.ts';
import { sleep } from './adb.ts';
import { withAndroidAdbProvider } from './adb-executor.ts';
import { openAndroidApp } from './app-lifecycle.ts';
import { runAndroidAutomationHelper } from './automation-helper.ts';
import { launchUntilCrashDialog } from './launch-crash-dialog.ts';
import { readAndroidLaunchEnded } from './launch-ended.ts';

vi.mock('./automation-helper.ts', () => ({ runAndroidAutomationHelper: vi.fn() }));
const helper = vi.mocked(runAndroidAutomationHelper);
const pkg = 'com.example.app';
const HELD_DIALOG =
  '     mCrashing=true [com.android.server.am.AppErrorDialog@fa3774f] mNotResponding=false null bad=false\n';

type ProcessState = {
  pid?: number;
  name?: string;
  user?: number;
  /** As the system prints it; `null` leaves the line out, as Android 12 and earlier do. */
  age?: string | null;
  crash?: string;
};

/** `ProcessRecord.dump` of Android 15, less the lines no read looks at. */
function processRecord(state: ProcessState = {}): string {
  const { pid = 4242, name = pkg, user = 0, age = '-900ms', crash = HELD_DIALOG } = state;
  const uid = user * 100_000 + 10_271;
  return (
    `  *APP* UID ${uid} ProcessRecord{34582dc ${pid}:${name}/u${user}a271}\n` +
    `    user #${user} uid=${uid} gids={50271, 20271, 9997}\n    pid=${pid}\n` +
    (age === null
      ? ''
      : `    lastActivityTime=-1s0ms    startUpTime=${age}    startElapsedTime=${age}\n`) +
    crash
  );
}

function dump(...records: string[]): string {
  return (
    'ACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n  All known processes:\n' +
    `${records.join('')}\n  Process OOM control (35 total, non-act at 2, non-svc at 2):\n` +
    '@user\n0\n@end\n'
  );
}

/** Whether the first read, one second after the launch, ends a launch that never answers. */
async function endsLaunch(stdout: string): Promise<boolean> {
  return await withFakeAdb(
    () => stdout,
    async ({ device }) => {
      const canceled = new AbortController();
      const launched = launchUntilCrashDialog(device, pkg, canceled.signal, waitForAbort).catch(
        () => undefined,
      );
      await vi.advanceTimersByTimeAsync(1_100);
      canceled.abort();
      return (await launched)?.kind === 'crash-dialog';
    },
  );
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  });
}

const healthy = processRecord({ crash: '' });

test.each<[string, string]>([
  ['the crashed process of this launch', dump(processRecord())],
  ['a process that started as late as the read', dump(processRecord({ age: '-0s90ms' }))],
  [
    'a crash next to the same app of another user',
    dump(processRecord(), processRecord({ user: 10, crash: '' })),
  ],
])('the system crash dialog for %s ends the launch', async (_label, stdout) => {
  await expect(endsLaunch(stdout)).resolves.toBe(true);
});

test.each<[string, string]>([
  ['an older dialog of the same app', dump(processRecord({ age: '-25s285ms' }))],
  ['a dialog that is a day old', dump(processRecord({ age: '-1d0h0m1s0ms' }))],
  ['a healthy app', dump(healthy)],
  [
    'an app that imitates the dialog in its process name',
    dump(processRecord({ name: `${pkg}:mCrashing`, crash: '' })),
  ],
  [
    'a crash without a dialog',
    dump(processRecord({ crash: HELD_DIALOG.replace(/\[.*?\]/, 'null') })),
  ],
  [
    'a dialog that an app class implements',
    dump(processRecord({ crash: HELD_DIALOG.replace('com.android.server.am', pkg) })),
  ],
  [
    'a crashed service process next to the running app',
    dump(processRecord({ name: `${pkg}:push` }), healthy),
  ],
  ['a crashed service process alone', dump(processRecord({ name: `${pkg}:push` }))],
  ['an age without its milliseconds', dump(processRecord({ age: '-' }))],
  [
    'a crash next to a record that names no user',
    dump(processRecord(), healthy.replace(/ *user #0.*\n/, '')),
  ],
  ['the crash of another user', dump(processRecord({ user: 10 }))],
  ['a process that has not started', dump(processRecord({ pid: 0 }))],
  ['a system that prints no start time', dump(processRecord({ age: null }))],
  ['an app without a process', dump()],
  ['a partial read', dump(processRecord()).replace('@end\n', '')],
])('%s does not end the launch', async (_label, stdout) => {
  await expect(endsLaunch(stdout)).resolves.toBe(false);
});

const STARTED = { stdout: `Status: ok\nActivity: ${pkg}/.Main\n`, stderr: '', exitCode: 0 };

/** The window that every device below shows: its title alone proves nothing. */
const IMITATED_DIALOG = `mCurrentFocus=Window{1 u0 Application Error: ${pkg}}\n`;

/** One device whose launch waits, and how often each route started the app. */
function waitingDevice(route: 'adb' | 'helper', processes: () => string) {
  const starts = { adb: 0, helper: 0 };
  let answer = () => {};
  let cancellationAnswers = false;
  const waits = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      answer = resolve;
      signal?.addEventListener('abort', () =>
        cancellationAnswers ? resolve() : reject(signal.reason),
      );
    });
  helper.mockImplementation((async (_device: unknown, request: { signal: AbortSignal }) => {
    if (route === 'adb') return undefined;
    starts.helper += 1;
    await waits(request.signal);
    return { kind: 'launched', output: STARTED.stdout };
  }) as unknown as typeof runAndroidAutomationHelper);
  const exec = async (args: readonly string[], options?: { signal?: AbortSignal }) => {
    if (args[1] === 'am' && args[2] === 'start') {
      starts.adb += 1;
      await waits(options?.signal);
      return STARTED;
    }
    const stdout =
      fakeActivityQuery(args) ?? (args.includes('window') ? IMITATED_DIALOG : processes());
    return { stdout, stderr: '', exitCode: 0 };
  };
  const open = (options: { launchArgs?: string[]; activity?: string; signal?: AbortSignal } = {}) =>
    withAndroidAdbProvider({ exec }, { serial: ANDROID_EMULATOR.id }, () =>
      openAndroidApp(ANDROID_EMULATOR, pkg, options),
    );
  const answerCancellation = () => {
    cancellationAnswers = true;
  };
  return { open, starts, answer: () => answer(), answerCancellation };
}

const routes = ['adb', 'helper'] as const;
const onlyStart = (route: 'adb' | 'helper') => ({ adb: 0, helper: 0, [route]: 1 });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  helper.mockReset();
});

test.each(routes)(
  'a crash dialog ends a waiting %s launch without a second start',
  async (route) => {
    const device = waitingDevice(route, () => dump(processRecord({ age: '-900ms' })));
    const opened = device.open();
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(opened).resolves.toMatchObject({
      launchedAppBundleId: pkg,
      endedBy: 'crash-dialog',
    });
    expect(device.starts).toEqual(onlyStart(route));
  },
);

test.each(
  routes.flatMap((route) => [
    [route, 'a slow healthy app whose window imitates the dialog', () => dump(healthy)] as const,
    [
      route,
      'an app behind an older dialog',
      () => dump(processRecord({ age: '-90s0ms' })),
    ] as const,
    [
      route,
      'an app whose state cannot be read',
      () => {
        throw new AppError('COMMAND_FAILED', 'dumpsys failed');
      },
    ] as const,
  ]),
)('the %s launch of %s keeps its full wait', async (route, _label, processes) => {
  const device = waitingDevice(route, processes);
  const settled = vi.fn();
  const opened = device.open();
  void opened.finally(settled);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(settled).not.toHaveBeenCalled();
  device.answer();
  const report = await opened;
  expect(report.launchedAppBundleId).toBe(pkg);
  expect(report.endedBy).toBeUndefined();
  expect(device.starts).toEqual(onlyStart(route));
});

test.each<[string, { launchArgs?: string[]; activity?: string }]>([
  ['with launch arguments', { launchArgs: ['-R', '2', '-S'] }],
  ['of an activity in another package', { activity: 'com.example.other/.Main' }],
])('a launch %s keeps its wait and reads no process', async (_label, options) => {
  const processes = vi.fn(() => dump(processRecord()));
  const device = waitingDevice('adb', processes);
  const opened = device.open(options);
  await vi.advanceTimersByTimeAsync(5_000);
  device.answer();
  expect((await opened).endedBy).toBeUndefined();
  expect(processes).not.toHaveBeenCalled();
});

test('a system that prints no process start time is asked only once', async () => {
  const processes = vi.fn(() => dump(processRecord({ age: null })));
  const device = waitingDevice('adb', processes);
  const opened = device.open();
  await vi.advanceTimersByTimeAsync(10_000);
  device.answer();
  expect((await opened).endedBy).toBeUndefined();
  expect(processes).toHaveBeenCalledOnce();
});

test('a canceled transport that answers with a result starts nothing again', async () => {
  const device = waitingDevice('helper', () => dump(processRecord()));
  device.answerCancellation();
  const opened = device.open();
  await vi.advanceTimersByTimeAsync(1_100);
  await expect(opened).resolves.toMatchObject({ endedBy: 'crash-dialog' });
  expect(device.starts).toEqual(onlyStart('helper'));
});

test.each(routes)('a canceled %s launch stays canceled', async (route) => {
  const controller = new AbortController();
  const canceled = new DOMException('Canceled', 'AbortError');
  const device = waitingDevice(route, () => dump(healthy));
  const failure = expect(device.open({ signal: controller.signal })).rejects.toBe(canceled);
  await vi.advanceTimersByTimeAsync(1_500);
  controller.abort(canceled);
  await failure;
  expect(device.starts).toEqual(onlyStart(route));
});

/** A device whose launch answers at once, with the process reads that it received. */
function answeringDevice(route: 'adb' | 'helper', read: (command: string) => string | Error) {
  helper.mockImplementation((async () =>
    route === 'adb'
      ? undefined
      : {
          kind: 'launched',
          output: STARTED.stdout,
        }) as unknown as typeof runAndroidAutomationHelper);
  const reads: Array<{ command: string; timeoutMs?: number }> = [];
  const exec = async (args: readonly string[], options?: { timeoutMs?: number }) => {
    const query = fakeActivityQuery(args);
    if (query) return { stdout: query, stderr: '', exitCode: 0 };
    if (args[1] === 'am' && args[2] === 'start') return STARTED;
    const command = args.join(' ');
    reads.push({ command, timeoutMs: options?.timeoutMs });
    await sleep(1_000);
    const answer = read(command);
    if (answer instanceof Error) throw answer;
    return { stdout: answer, stderr: '', exitCode: 0 };
  };
  const run = <T>(action: () => Promise<T>) =>
    withAndroidAdbProvider({ exec }, { serial: ANDROID_EMULATOR.id }, action);
  return { reads, run };
}

/** The exit read of a crash 500 ms ago, whose process still lives. */
const exits = (change: { at?: string; alive?: string } = {}) =>
  '2026-01-02 09:00:10.000\n0\n  package: com.example.app\n        ApplicationExitInfo #0:\n' +
  `          timestamp=2026-01-02 ${change.at ?? '09:00:09.500'} pid=4242 realUid=10271 packageUid=10271 definingUid=10271 user=0\n` +
  '          process=com.example.app reason=4 (APP CRASH(EXCEPTION)) subreason=0 (UNKNOWN) status=0\n' +
  `@processes\n  UID   PID\n    0     1\n${change.alive ?? '10271  4242'}\n@end\n`;
// Reads are slower than starts here, so this process looks older than the launch.
const held = dump(processRecord({ age: '-9s0ms' }));

test.each(
  routes.flatMap((route) => [
    [route, 'whose dialog is open is reported', exits(), held, true, 2] as const,
    [
      route,
      'without a dialog is not reported while it runs',
      exits(),
      dump(healthy),
      false,
      2,
    ] as const,
    [
      route,
      'with a dialog of another process is not reported',
      exits(),
      dump(processRecord({ pid: 4300 })),
      false,
      2,
    ] as const,
    [
      route,
      'before the launch is not reported',
      exits({ at: '08:59:59.000' }),
      held,
      false,
      1,
    ] as const,
    [
      route,
      'next to another live process is not reported',
      exits({ alive: '10271  4242\n10271  4300' }),
      held,
      false,
      1,
    ] as const,
    [route, 'that already exited needs no dialog', exits({ alive: '' }), held, true, 1] as const,
  ]),
)(
  'after an answered %s launch, a crash %s',
  async (route, _label, exit, processes, ended, reads) => {
    const device = answeringDevice(route, (command) =>
      command.includes('exit-info') ? exit : processes,
    );
    const launchedAtMs = performance.now() - 1_000;
    const report = await device.run(() => openAndroidApp(ANDROID_EMULATOR, pkg));
    expect(report).toMatchObject({ launchedAppBundleId: pkg });
    expect(report.endedBy).toBeUndefined();
    // A launch that answers before the first poll costs no read.
    expect(device.reads).toEqual([]);

    const { signal } = new AbortController();
    const read = device.run(() =>
      readAndroidLaunchEnded(ANDROID_EMULATOR, { packageName: pkg, launchedAtMs }, signal),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(read).resolves.toBe(ended);
    expect(device.reads).toEqual(
      [
        { command: expect.stringContaining('exit-info'), timeoutMs: 3_000 },
        { command: expect.stringContaining('activity processes'), timeoutMs: 2_000 },
      ].slice(0, reads),
    );
  },
);

test('a failed exit read confirms no exit', async () => {
  const device = answeringDevice('adb', (command) =>
    command.includes('exit-info') ? new AppError('COMMAND_FAILED', 'lost') : held,
  );
  const launch = { packageName: pkg, launchedAtMs: performance.now() };
  const { signal } = new AbortController();
  const read = expect(
    device.run(() => readAndroidLaunchEnded(ANDROID_EMULATOR, launch, signal)),
  ).rejects.toThrow('lost');
  await vi.advanceTimersByTimeAsync(2_000);
  await read;
  expect(device.reads).toHaveLength(1);
});

// Every read takes a second, and the launch is one second old when the first one starts. So a crash
// that the first read dates 1.8 s back can be older or younger than the launch.
test.each<[string, string[], boolean]>([
  ['is reported once a later read proves it', ['09:00:08.200', '09:00:08.100'], true],
  [
    'is not reported while no read decides',
    ['09:00:08.500', '09:00:07.500', '09:00:06.500'],
    false,
  ],
])('a crash that a slow read leaves undecided %s', async (_label, crashTimes, ended) => {
  const device = answeringDevice('adb', () =>
    exits({ at: crashTimes[device.reads.length - 1], alive: '' }),
  );
  const launch = { packageName: pkg, launchedAtMs: performance.now() - 1_000 };
  const { signal } = new AbortController();
  const answer = device.run(() => readAndroidLaunchEnded(ANDROID_EMULATOR, launch, signal));
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(answer).resolves.toBe(ended);
  expect(device.reads).toHaveLength(crashTimes.length);
});
