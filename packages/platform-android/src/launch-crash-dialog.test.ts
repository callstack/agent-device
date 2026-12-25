import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import './__tests__/test-utils/android-host-test-setup.ts';
import { fakeActivityQuery, withFakeAdb } from './__tests__/test-utils/fake-adb.ts';
import { ANDROID_EMULATOR } from './__tests__/test-utils/device-fixtures.ts';
import { withAndroidAdbProvider } from './adb-executor.ts';
import { openAndroidApp } from './app-lifecycle.ts';
import { runAndroidAutomationHelper } from './automation-helper.ts';
import { launchUntilCrashDialog } from './launch-crash-dialog.ts';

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
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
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
