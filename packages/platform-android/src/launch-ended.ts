import { sleep } from '@agent-device/host-kit/retry';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { deviceShellArgv, shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { runAndroidAdb } from './adb.ts';
import type { AndroidAdbExecutorResult } from './adb-transport.ts';
import type { AndroidCommandExecutor } from './app-state.ts';

/**
 * How often a pending launch is checked for a process that already ended. The first check comes
 * after an ordinary launch has returned, so that launch costs no extra device call.
 */
const ANDROID_LAUNCH_ENDED_POLL_MS = 5_000;

/**
 * `ApplicationExitInfo` reasons for a process that ended by itself: EXIT_SELF, CRASH, CRASH_NATIVE,
 * ANR and INITIALIZATION_FAILURE. The other reasons name a stop by the user or the system, such as
 * the force-stop of `open --relaunch`.
 */
const SELF_ENDED_REASONS = new Set(['1', '4', '5', '6', '7']);
const EXIT_RECORD = /timestamp=(\S+ \S+) pid=(\d+)[^\n]*\n\s*process=(\S+) reason=(\d+)/g;

/**
 * Whether the system recorded that the app process of the launch at `launchedAtMs` ended by itself.
 * Android 11 and later keep these records. A missing process alone proves nothing, because an app
 * that never started has none either, so a device without a record answers false.
 */
export async function readAndroidLaunchEnded(
  run: AndroidCommandExecutor,
  launch: Readonly<{ packageName: string; launchedAtMs: number }>,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const packageName = shellQuote(launch.packageName);
  const launchAgeMs = Date.now() - launch.launchedAtMs;
  const result = await run(
    deviceShellArgv('adb', 'shell', [
      shellFragment(
        `date '+%F %T.%3N'; echo "pids=$(pidof ${packageName})"; dumpsys activity exit-info ${packageName}`,
      ),
    ]),
    { allowFailure: true, timeoutMs: 3000 },
  );
  signal?.throwIfAborted();
  return parseAndroidLaunchEnded(result.stdout ?? '', launch.packageName, launchAgeMs);
}

function parseAndroidLaunchEnded(
  stdout: string,
  packageName: string,
  launchAgeMs: number,
): boolean {
  const [deviceTime = '', pids = ''] = stdout.split('\n');
  const latest = [...stdout.matchAll(EXIT_RECORD)].find(
    ([, , , process]) => process === packageName,
  );
  if (!latest || !pids.startsWith('pids=')) return false;
  const [, endedAt = '', pid, , reason = ''] = latest;
  // Both times come from the device, so its clock and time zone need not match the host.
  const endedDuringLaunch =
    deviceTimeMs(endedAt) >= deviceTimeMs(deviceTime) - launchAgeMs &&
    SELF_ENDED_REASONS.has(reason);
  // A crash dialog keeps the ended process listed. Any other process is a restarted app.
  const restarted = pids
    .slice('pids='.length)
    .split(/\s+/)
    .some((running) => running !== '' && running !== pid);
  return endedDuringLaunch && !restarted;
}

/** NaN for an unreadable time, which no comparison accepts. */
function deviceTimeMs(time: string): number {
  return Date.parse(`${time.trim().replace(' ', 'T')}Z`);
}

/**
 * `am start -W` does not return while Android shows the crash dialog of an app that ended before
 * its first activity. Such a launch was dispatched and is over, so its wait stops here and the
 * result is `undefined`.
 */
export async function startUntilLaunchEnded(
  device: DeviceInfo,
  packageName: string,
  signal: AbortSignal,
  start: (signal: AbortSignal) => Promise<AndroidAdbExecutorResult>,
): Promise<AndroidAdbExecutorResult | undefined> {
  const launch = { packageName, launchedAtMs: Date.now() };
  const settled = new AbortController();
  const ended = new AbortController();
  const watch = async () => {
    const watchSignal = AbortSignal.any([signal, settled.signal]);
    while (!ended.signal.aborted) {
      await sleep(ANDROID_LAUNCH_ENDED_POLL_MS, watchSignal);
      watchSignal.throwIfAborted();
      const run: AndroidCommandExecutor = async (args, options) =>
        await runAndroidAdb(device, args, { ...options, signal: watchSignal });
      if (await readAndroidLaunchEnded(run, launch, watchSignal).catch(() => false)) ended.abort();
    }
  };
  const watching = watch().catch(() => {});
  try {
    return await start(AbortSignal.any([signal, ended.signal]));
  } catch (error) {
    if (ended.signal.aborted && !signal.aborted) return undefined;
    throw error;
  } finally {
    settled.abort();
    await watching;
  }
}
