import type { DeviceInfo } from '@agent-device/kernel/device';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { Deadline } from '@agent-device/host-kit/retry';
import { runAndroidShell } from './adb.ts';
import { readCrashDialogProcess } from './launch-crash-dialog.ts';

/** Bounds both reads together. */
const LAUNCH_ENDED_TIMEOUT_MS = 3_000;

/** `ApplicationExitInfo`: EXIT_SELF, CRASH, CRASH_NATIVE, ANR and INITIALIZATION_FAILURE. */
const SELF_ENDED_REASONS = new Set(['1', '4', '5', '6', '7']);
const CRASH_REASONS = new Set(['4', '5']);
/** Android 11 and 12 print one field per line, later versions print several. */
const EXIT_RECORD =
  /^\s*timestamp=(\S+ \S+)\s+pid=(\d+)\s+realUid=\d+\s+packageUid=(\d+)\s+definingUid=\d+\s+user=(\d+)\s+process=\S+\s+reason=(\d+)\s/;

/**
 * Whether the system recorded that the app of this launch ended by itself and nothing of it runs,
 * except the crashed process that the system holds for its crash dialog. Everything short of full
 * proof answers false, such as a partial read.
 */
export async function readAndroidLaunchEnded(
  device: DeviceInfo,
  launch: Readonly<{ packageName: string; launchedAtMs: number }>,
  signal: AbortSignal,
): Promise<boolean> {
  const launchAgeMs = performance.now() - launch.launchedAtMs;
  const exitInfo = `dumpsys activity exit-info ${shellQuote(launch.packageName)}`;
  const script = `date '+%F %T.%3N' && am get-current-user && ${exitInfo} && echo @processes && ps -A -o UID,PID && echo @end`;
  const deadline = Deadline.fromTimeoutMs(LAUNCH_ENDED_TIMEOUT_MS);
  const options = { signal, timeoutMs: LAUNCH_ENDED_TIMEOUT_MS };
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
  const endedInLaunch = endedBeforeReadMs >= 0 && endedBeforeReadMs <= launchAgeMs;
  if (!endedInLaunch || !SELF_ENDED_REASONS.has(reason)) return false;

  // Without init in the list, the read does not show the processes of other users.
  if (!/^ *0 +1$/m.test(processes)) return false;
  const alive = [...processes.matchAll(/^ *(\d+) +(\d+)$/gm)].filter((line) => line[1] === uid);
  if (alive.length === 0) return true;
  const onlyCrashedAlive = alive.every((line) => line[2] === pid) && CRASH_REASONS.has(reason);
  if (!onlyCrashedAlive || deadline.isExpired()) return false;
  const { crashed } = await readCrashDialogProcess(device, launch.packageName, {
    signal,
    timeoutMs: deadline.remainingMs(),
  });
  return crashed?.pid === pid;
}

/** NaN for an unreadable time, which no comparison accepts. */
function deviceTimeMs(time: string): number {
  return Date.parse(`${time.replace(' ', 'T')}Z`);
}
