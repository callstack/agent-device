import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import './__tests__/test-utils/android-host-test-setup.ts';
import { fakeActivityQuery } from './__tests__/test-utils/fake-adb.ts';
import { ANDROID_EMULATOR } from './__tests__/test-utils/device-fixtures.ts';
import { withAndroidAdbProvider } from './adb-executor.ts';
import { openAndroidApp, type OpenAndroidAppOptions } from './app-lifecycle.ts';
import { runAndroidAutomationHelper } from './automation-helper.ts';
// Loaded here, because the lazy import of a launch does not wait for the fake clock.
import './launch-crash-dialog.ts';
import {
  HELD_CRASH,
  exitAnswer,
  exitRecord,
  processAnswer,
  processRecord,
} from './launch-ended.fixtures.ts';

vi.mock('./automation-helper.ts', () => ({ runAndroidAutomationHelper: vi.fn() }));
const helper = vi.mocked(runAndroidAutomationHelper);
const pkg = 'com.example.app';
const STARTED = { stdout: `Status: ok\nActivity: ${pkg}/.Main\n`, stderr: '', exitCode: 0 };

type Route = 'adb' | 'helper';
const routes = ['adb', 'helper'] as const;

/** A device whose launch waits for `answer`, with its starts and the state reads it received. */
function waitingDevice(
  route: Route,
  exits: () => string,
  processes = processAnswer(processRecord()),
) {
  const starts = { adb: 0, helper: 0 };
  const reads: string[] = [];
  const launch = { answer: () => {}, answersCancellation: false };
  const wait = (signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      launch.answer = resolve;
      signal?.addEventListener('abort', () =>
        launch.answersCancellation ? resolve() : reject(signal.reason),
      );
    });
  helper.mockImplementation(async (_device, { signal }) => {
    if (route === 'adb') return undefined;
    starts.helper += 1;
    await wait(signal);
    return { kind: 'launched', output: STARTED.stdout };
  });
  const exec = async (args: readonly string[], options?: { signal?: AbortSignal }) => {
    if (args[1] === 'am' && args[2] === 'start') {
      starts.adb += 1;
      await wait(options?.signal);
      return STARTED;
    }
    const query = fakeActivityQuery(args);
    if (query) return { stdout: query, stderr: '', exitCode: 0 };
    const command = args.join(' ');
    reads.push(command);
    // The title of this window imitates the dialog on every device here, and proves nothing.
    const window = `mCurrentFocus=Window{1 u0 Application Error: ${pkg}}\n`;
    const state = command.includes('exit-info') ? exits() : processes;
    return { stdout: command.includes('dumpsys window') ? window : state, stderr: '', exitCode: 0 };
  };
  const open = (options: OpenAndroidAppOptions = {}) =>
    withAndroidAdbProvider({ exec }, { serial: ANDROID_EMULATOR.id }, () =>
      openAndroidApp(ANDROID_EMULATOR, pkg, options),
    );
  return { open, starts, reads, launch };
}

const onlyStart = (route: Route) => ({ adb: 0, helper: 0, [route]: 1 });
/** A crash 0.4 s before a read, so the first poll of a launch finds it. */
const HELD_NOW = HELD_CRASH.replace('09:00:08.500', '09:00:09.600');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  helper.mockReset();
});

test.each([
  ['adb', false],
  ['helper', false],
  // A canceled transport can answer with a result, which must not fall back to another start.
  ['helper', true],
] as const)(
  'a crash dialog ends a waiting %s launch without a second start (answers cancellation: %s)',
  async (route, answersCancellation) => {
    const device = waitingDevice(route, () => HELD_NOW);
    device.launch.answersCancellation = answersCancellation;
    const opened = device.open();
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(opened).resolves.toMatchObject({
      launchedAppBundleId: pkg,
      endedBy: 'crash-dialog',
    });
    expect(device.starts).toEqual(onlyStart(route));
  },
);

const unreadable = () => {
  throw new AppError('COMMAND_FAILED', 'dumpsys failed');
};
test.each(
  routes.flatMap((route) => [
    [route, 'a slow healthy app', () => exitAnswer({ records: [], alive: '10271 4242' })] as const,
    [
      route,
      'an app behind an older dialog',
      () =>
        exitAnswer({
          records: [exitRecord({ at: '2026-01-02 08:58:00.000' })],
          alive: '10271 4242',
        }),
    ] as const,
    // Android can still start the app again, so only the held dialog cancels a launch.
    [
      route,
      'an app that crashed without a dialog',
      () => exitAnswer({ records: [exitRecord({ at: '2026-01-02 09:00:09.600' })] }),
    ] as const,
    [
      route,
      'a healthy app next to its crashed service process',
      () => HELD_NOW.replace('10271 4242', '10271 4242\n10271 4300'),
    ] as const,
    [route, 'an app whose state cannot be read', unreadable] as const,
  ]),
)('the %s launch of %s keeps its full wait', async (route, _label, exits) => {
  const device = waitingDevice(route, exits);
  const settled = vi.fn();
  const opened = device.open();
  void opened.finally(settled);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(settled).not.toHaveBeenCalled();
  device.launch.answer();
  const report = await opened;
  expect(report.launchedAppBundleId).toBe(pkg);
  expect(report.endedBy).toBeUndefined();
  expect(device.starts).toEqual(onlyStart(route));
});

test.each<[string, number, OpenAndroidAppOptions]>([
  ['that answers at once', 0, {}],
  ['with launch arguments', 5_000, { launchArgs: ['-R', '2', '-S'] }],
  ['of an activity in another package', 5_000, { activity: 'com.example.other/.Main' }],
])('a launch %s reads no process state', async (_label, answersAfterMs, options) => {
  const device = waitingDevice('adb', () => HELD_NOW);
  const opened = device.open(options);
  await vi.advanceTimersByTimeAsync(answersAfterMs);
  device.launch.answer();
  expect((await opened).endedBy).toBeUndefined();
  expect(device.reads).toEqual([]);
});

test.each(routes)('a canceled %s launch stays canceled', async (route) => {
  const controller = new AbortController();
  const canceled = new DOMException('Canceled', 'AbortError');
  const device = waitingDevice(route, () => exitAnswer({ records: [] }));
  const failure = expect(device.open({ signal: controller.signal })).rejects.toBe(canceled);
  await vi.advanceTimersByTimeAsync(1_500);
  controller.abort(canceled);
  await failure;
  expect(device.starts).toEqual(onlyStart(route));
});
