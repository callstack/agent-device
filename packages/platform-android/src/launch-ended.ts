import type { DeviceInfo } from '@agent-device/kernel/device';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { Deadline } from '@agent-device/host-kit/retry';
import { runAndroidShell } from './adb.ts';
import { readLaunchCrashDialog, type AndroidLaunch } from './launch-crash-dialog.ts';

/** Bounds both reads together. */
const LAUNCH_ENDED_TIMEOUT_MS = 3_000;

/** `ApplicationExitInfo`: EXIT_SELF, CRASH, CRASH_NATIVE, ANR and INITIALIZATION_FAILURE. */
const SELF_ENDED_REASONS = new Set(['1', '4', '5', '6', '7']);
/** Android 11 and 12 print one field per line, later versions print several. */
const EXIT_RECORD =
  /^\s*timestamp=(\S+ \S+)\s+pid=\d+\s+realUid=\d+\s+packageUid=(\d+)\s+definingUid=\d+\s+user=(\d+)\s+process=\S+\s+reason=(\d+)\s/;

/**
 * Whether the app of this launch ended: by the system's exit record, or because it crashed and the
 * system still holds its process for the crash dialog. Everything short of full proof answers false.
 */
export async function readAndroidLaunchEnded(
  device: DeviceInfo,
  launch: AndroidLaunch,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Deadline.fromTimeoutMs(LAUNCH_ENDED_TIMEOUT_MS);
  const options = () => ({ signal, timeoutMs: deadline.remainingMs() });
  // A failed exit read proves nothing about the dialog.
  if (await readExitRecord(device, launch, options()).catch(() => false)) return true;
  signal.throwIfAborted();
  if (deadline.isExpired()) return false;
  return (await readLaunchCrashDialog(device, launch, options())) === 'proven';
}

/** Whether the system recorded that the app ended by itself and nothing of it runs. */
async function readExitRecord(
  device: DeviceInfo,
  launch: AndroidLaunch,
  options: Readonly<{ signal: AbortSignal; timeoutMs: number }>,
): Promise<boolean> {
  const launchAgeMs = performance.now() - launch.launchedAtMs;
  const exitInfo = `dumpsys activity exit-info ${shellQuote(launch.packageName)}`;
  const script = `date '+%F %T.%3N' && am get-current-user && ${exitInfo} && echo @processes && ps -A -o UID,PID && echo @end`;
  const { stdout } = await runAndroidShell(device, [shellFragment(script)], options);
  const [, clock = '', user, exits = '', processes = ''] =
    /^(.+)\n(\d+)\n([^]*)\n@processes\n([^]*)\n@end\s*$/.exec(stdout.replaceAll('\r', '')) ?? [];

  // The system lists the newest record of a user first.
  const latest = exits
    .split(/^\s*ApplicationExitInfo #\d+:$/m)
    .slice(1)
    .filter((record) => !record.includes('description=recoverable_crash'))
    .map((record) => EXIT_RECORD.exec(record))
    .find((record) => record === null || record[3] === user);
  if (!latest) return false;
  const [, endedAt = '', uid, , reason = ''] = latest;
  const endedBeforeReadMs = deviceTimeMs(clock) - deviceTimeMs(endedAt);
  const endedInLaunch = endedBeforeReadMs >= 0 && endedBeforeReadMs <= launchAgeMs;
  if (!endedInLaunch || !SELF_ENDED_REASONS.has(reason)) return false;

  // Without init in the list, the read does not show the processes of other users.
  if (!/^ *0 +1$/m.test(processes)) return false;
  return ![...processes.matchAll(/^ *(\d+) +\d+$/gm)].some((line) => line[1] === uid);
}

/** NaN for an unreadable time, which no comparison accepts. */
function deviceTimeMs(time: string): number {
  return Date.parse(`${time.replace(' ', 'T')}Z`);
}
