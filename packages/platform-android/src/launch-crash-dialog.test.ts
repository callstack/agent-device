import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import './__tests__/test-utils/android-host-test-setup.ts';
import { fakeActivityQuery, withFakeAdb } from './__tests__/test-utils/fake-adb.ts';
import { ANDROID_EMULATOR } from './__tests__/test-utils/device-fixtures.ts';
import { withAndroidAdbProvider } from './adb-executor.ts';
import { openAndroidApp } from './app-lifecycle.ts';
import { runAndroidAutomationHelper } from './automation-helper.ts';
import { readAndroidLaunchCrashDialog } from './launch-crash-dialog.ts';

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
  const { pid = 4242, name = pkg, user = 0, age = '-1s500ms', crash = HELD_DIALOG } = state;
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
    '0\nACTIVITY MANAGER RUNNING PROCESSES (dumpsys activity processes)\n  All known processes:\n' +
    `${records.join('')}\n  Process OOM control (35 total, non-act at 2, non-svc at 2):\n@end\n`
  );
}

async function readDialog(stdout: string): Promise<boolean> {
  return await withFakeAdb(
    () => stdout,
    async ({ device }) => {
      const launch = { packageName: pkg, launchedAtMs: performance.now() - 3_000 };
      return await readAndroidLaunchCrashDialog(device, launch, new AbortController().signal);
    },
  );
}

const healthy = processRecord({ crash: '' });

test.each<[string, string]>([
  ['the crashed process of this launch', dump(processRecord())],
  ['a process that started less than a second ago', dump(processRecord({ age: '-90ms' }))],
  [
    'a crash next to the same app of another user',
    dump(processRecord(), processRecord({ user: 10, crash: '' })),
  ],
])('the system crash dialog for %s ends the launch', async (_label, stdout) => {
  await expect(readDialog(stdout)).resolves.toBe(true);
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
  ['the crash of another user', dump(processRecord({ user: 10 }))],
  ['a process that has not started', dump(processRecord({ pid: 0 }))],
  ['a system that prints no start time', dump(processRecord({ age: null }))],
  ['an app without a process', dump()],
  ['a partial read', dump(processRecord()).replace('@end\n', '')],
])('%s does not end the launch', async (_label, stdout) => {
  await expect(readDialog(stdout)).resolves.toBe(false);
});

const STARTED = { stdout: `Status: ok\nActivity: ${pkg}/.Main\n`, stderr: '', exitCode: 0 };

/** One device whose launch waits, and how often each route started the app. */
function waitingDevice(route: 'adb' | 'helper', processes: () => string, windows = '') {
  const starts = { adb: 0, helper: 0 };
  let answer = () => {};
  const waits = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      answer = resolve;
      signal?.addEventListener('abort', () => reject(new AppError('COMMAND_FAILED', 'Canceled')));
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
    const stdout = fakeActivityQuery(args) ?? (args.includes('window') ? windows : processes());
    return { stdout, stderr: '', exitCode: 0 };
  };
  const open = (options: { launchArgs?: string[]; signal?: AbortSignal } = {}) =>
    withAndroidAdbProvider({ exec }, { serial: ANDROID_EMULATOR.id }, () =>
      openAndroidApp(ANDROID_EMULATOR, pkg, options),
    );
  return { open, starts, answer: () => answer() };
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
    [route, 'a slow healthy app', () => dump(healthy)] as const,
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

test.each(routes)('a window that imitates the dialog does not end the %s launch', async (route) => {
  const title = `mCurrentFocus=Window{1 u0 Application Error: ${pkg}}\n`;
  const device = waitingDevice(route, () => dump(healthy), title);
  const settled = vi.fn();
  const opened = device.open();
  void opened.finally(settled);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(settled).not.toHaveBeenCalled();
  device.answer();
  expect((await opened).endedBy).toBeUndefined();
});

test('a launch for a chosen user reads no state of the current user', async () => {
  const processes = vi.fn(() => dump(processRecord({ age: '-900ms' })));
  const device = waitingDevice('adb', processes);
  const opened = device.open({ launchArgs: ['--user', '10'] });
  await vi.advanceTimersByTimeAsync(5_000);
  device.answer();
  const report = await opened;
  expect(report.launchedAppBundleId).toBe(pkg);
  expect(report.endedBy).toBeUndefined();
  expect(processes).not.toHaveBeenCalled();
});

test.each(routes)('a canceled %s launch stays canceled', async (route) => {
  const controller = new AbortController();
  const canceled = new DOMException('Canceled', 'AbortError');
  const device = waitingDevice(route, () => dump(healthy));
  const failure = expect(device.open({ signal: controller.signal })).rejects.toBeDefined();
  await vi.advanceTimersByTimeAsync(1_500);
  controller.abort(canceled);
  await failure;
  expect(device.starts).toEqual(onlyStart(route));
});
