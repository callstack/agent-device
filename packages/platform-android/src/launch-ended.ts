import type { DeviceInfo } from '@agent-device/kernel/device';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { runAndroidShell } from './adb.ts';

/** `ApplicationExitInfo`: EXIT_SELF, CRASH, CRASH_NATIVE, ANR and INITIALIZATION_FAILURE. */
const SELF_ENDED_REASONS = new Set(['1', '4', '5', '6', '7']);
/** Android 11 and 12 print one field per line, later versions print several. */
const EXIT_RECORD =
  /^\s*timestamp=(\S+ \S+)\s+pid=(\d+)\s+realUid=\d+\s+packageUid=(\d+)\s+definingUid=\d+\s+user=(\d+)\s+process=\S+\s+reason=(\d+)\s/;
/** The launch and the clock read reach the device with a different delay. */
const LAUNCH_TIME_MARGIN_MS = 500;
const READ_TIMEOUT_MS = 3_000;

/**
 * Whether the system recorded that the app of this launch ended by itself and nothing of it runs.
 * Everything short of full proof answers false, such as a partial read.
 */
export async function readAndroidLaunchEnded(
  device: DeviceInfo,
  launch: Readonly<{ packageName: string; launchedAtMs: number }>,
  signal: AbortSignal,
): Promise<boolean> {
  const launchAgeMs = performance.now() - launch.launchedAtMs;
  const exitInfo = `dumpsys activity exit-info ${shellQuote(launch.packageName)}`;
  const script = `date '+%F %T.%3N' && am get-current-user && ${exitInfo} && echo @processes && ps -A -o UID,PID && echo @end`;
  const options = { signal, timeoutMs: READ_TIMEOUT_MS };
  const { stdout } = await runAndroidShell(device, [shellFragment(script)], options);
  const [, clock = '', user, exits = '', processes = ''] =
    /^(.+)\n(\d+)\n([^]*)\n@processes\n([^]*)\n@end\s*$/.exec(stdout.replaceAll('\r', '')) ?? [];

  // The system lists the newest record of a user first.
  const latest = exits
    .split(/^\s*ApplicationExitInfo #\d+:$/m)
    .slice(1)
    .filter((record) => !record.includes('description=recoverable_crash'))
    .map((record) => EXIT_RECORD.exec(record))
    .find((record) => record === null || record[4] === user);
  if (!latest) return false;
  const [, endedAt = '', pid, uid, , reason = ''] = latest;
  const endedBeforeReadMs = deviceTimeMs(clock) - deviceTimeMs(endedAt);
  const endedInLaunch =
    endedBeforeReadMs >= 0 && endedBeforeReadMs <= launchAgeMs + LAUNCH_TIME_MARGIN_MS;
  if (!endedInLaunch || !SELF_ENDED_REASONS.has(reason)) return false;

  // Without init in the list, the read does not show the processes of other users.
  if (!/^ *0 +1$/m.test(processes)) return false;
  const alive = [...processes.matchAll(/^ *(\d+) +(\d+)$/gm)].filter((line) => line[1] === uid);
  if (alive.length === 0) return true;
  // The crash dialog keeps the ended process alive.
  if (alive.some((line) => line[2] !== pid)) return false;
  return await showsAndroidCrashDialog(device, launch.packageName, signal);
}

/**
 * Whether Android shows its crash dialog for this app; an unreadable answer is no dialog. An app can
 * give its own window the same title, so the window must belong to the system.
 */
export async function showsAndroidCrashDialog(
  device: DeviceInfo,
  packageName: string,
  signal: AbortSignal,
): Promise<boolean> {
  const options = { signal, timeoutMs: READ_TIMEOUT_MS };
  const read = runAndroidShell(device, ['dumpsys', 'window', 'windows'], options);
  const { stdout } = await read.catch(() => ({ stdout: '' }));
  const dialogs =
    /^ *Window #\d+ .* Application Error: (\S+)\}:\s*\n.*\n *mOwnerUid=1000 .*package=android\s/gm;
  return [...stdout.matchAll(dialogs)].some((dialog) => dialog[1] === packageName);
}

/** NaN for an unreadable time, which no comparison accepts. */
function deviceTimeMs(time: string): number {
  return Date.parse(`${time.replace(' ', 'T')}Z`);
}
