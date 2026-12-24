import type { DeviceInfo } from '@agent-device/kernel/device';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { runAndroidShell } from './adb.ts';

/** `ApplicationExitInfo`: EXIT_SELF, CRASH, CRASH_NATIVE, ANR and INITIALIZATION_FAILURE. */
const SELF_ENDED_REASONS = new Set(['1', '4', '5', '6', '7']);
/** Android 11 and 12 print one field per line, later versions print several. */
const EXIT_RECORD =
  /^\s*timestamp=(\S+ \S+)\s+pid=(\d+)\s+realUid=\d+\s+packageUid=(\d+)\s+definingUid=\d+\s+user=(\d+)\s+process=\S+\s+reason=(\d+)\s/;
const SYSTEM_CHOOSER = /\s(?:android\/|\S+\/\S*(?:Resolver|Chooser)Activity)/;
/**
 * The launch and the clock read reach the device with a different delay. An exit this shortly
 * before the launch is no risk, because a launch that then started the app left a live process.
 */
const LAUNCH_TIME_MARGIN_MS = 500;

/**
 * Whether the system recorded that the app of this launch ended by itself and nothing of it runs.
 * A missing process alone proves nothing, because an app that never started has none either.
 * Everything short of full proof answers false, such as a failed or partial read.
 */
export async function readAndroidLaunchEnded(
  device: DeviceInfo,
  launch: Readonly<{ packageName: string; launchedAtMs: number }>,
  signal: AbortSignal,
): Promise<boolean> {
  const launchAgeMs = performance.now() - launch.launchedAtMs;
  const script = [
    "date '+%F %T.%3N'",
    'am get-current-user',
    `dumpsys activity exit-info ${shellQuote(launch.packageName)}`,
    'echo @processes',
    'ps -A -o UID,PID',
    'echo @focus',
    'dumpsys window | grep mCurrentFocus',
    'echo @end',
  ].join(' && ');
  const { stdout } = await runAndroidShell(device, [shellFragment(script)], {
    signal,
    timeoutMs: 3_000,
  });
  return provesLaunchEnded(stdout.replaceAll('\r', ''), launch.packageName, launchAgeMs);
}

function provesLaunchEnded(stdout: string, packageName: string, launchAgeMs: number): boolean {
  const sections = /^(.+)\n(\d+)\n([^]*)\n@processes\n([^]*)\n@focus\n([^]*)\n@end\s*$/.exec(
    stdout,
  );
  if (!sections) return false;
  const [, clock = '', user, exits = '', processes = '', focus = ''] = sections;
  if (SYSTEM_CHOOSER.test(focus) || !/mCurrentFocus=Window/.test(focus)) return false;

  const records = exits
    .split(/^\s*ApplicationExitInfo #\d+:$/m)
    .slice(1)
    .map((record) => EXIT_RECORD.exec(record));
  // The system lists the newest record of a user first.
  const latest = records.find((record) => record === null || record[4] === user);
  if (!latest) return false;
  const [, endedAt = '', pid, uid, , reason = ''] = latest;
  const endedBeforeReadMs = deviceTimeMs(clock) - deviceTimeMs(endedAt);
  const endedInLaunch =
    endedBeforeReadMs >= 0 && endedBeforeReadMs <= launchAgeMs + LAUNCH_TIME_MARGIN_MS;
  if (!endedInLaunch || !SELF_ENDED_REASONS.has(reason)) return false;

  const running = processes.split('\n').map((line) => line.trim().split(/\s+/));
  // Without init in the list, the read does not show the processes of other users.
  if (!running.some(([, runningPid]) => runningPid === '1')) return false;
  const alive = running.filter(([runningUid]) => runningUid === uid);
  // The crash dialog keeps the ended process alive.
  const crashDialog = focus.includes(` Application Error: ${packageName}}`);
  return alive.every(([, runningPid]) => crashDialog && runningPid === pid);
}

/** NaN for an unreadable time, which no comparison accepts. */
function deviceTimeMs(time: string): number {
  return Date.parse(`${time.replace(' ', 'T')}Z`);
}
