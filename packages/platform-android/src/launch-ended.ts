import type { DeviceInfo } from '@agent-device/kernel/device';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { Deadline } from '@agent-device/host-kit/retry';
import { runAndroidShell } from './adb.ts';
import { readCrashDialogProcess } from './launch-crash-dialog.ts';

/** Bounds all reads of one question together. */
const LAUNCH_ENDED_TIMEOUT_MS = 3_000;
const MAX_EXIT_READS = 5;

/** `ApplicationExitInfo`: EXIT_SELF, CRASH, CRASH_NATIVE, ANR and INITIALIZATION_FAILURE. */
const SELF_ENDED_REASONS = new Set(['1', '4', '5', '6', '7']);
const CRASH_REASONS = new Set(['4', '5']);
/** Android 11 and 12 print one field per line, later versions print several. */
const EXIT_RECORD =
  /^\s*timestamp=(\S+ \S+)\s+pid=(\d+)\s+realUid=\d+\s+packageUid=(\d+)\s+definingUid=\d+\s+user=(\d+)\s+process=\S+\s+reason=(\d+)\s/;

type ReadOptions = Readonly<{ signal: AbortSignal; timeoutMs: number }>;
type AndroidLaunch = Readonly<{ packageName: string; launchedAtMs: number }>;
/** The process of the launch that ended by itself, and the processes of its app that still run. */
type LaunchExit = Readonly<{ pid: string; crashed: boolean; alivePids: readonly string[] }>;

/**
 * Whether the system recorded that the app of this launch ended by itself and nothing of it runs,
 * except the crashed process that the system holds for its crash dialog. Everything short of full
 * proof answers false, such as a partial read.
 */
export async function readAndroidLaunchEnded(
  device: DeviceInfo,
  launch: AndroidLaunch,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Deadline.fromTimeoutMs(LAUNCH_ENDED_TIMEOUT_MS);
  const options = () => ({ signal, timeoutMs: deadline.remainingMs() });
  let exit = await readLaunchExit(device, launch, options());
  for (let reads = 1; exit === 'undecided' && reads < MAX_EXIT_READS; reads += 1) {
    if (deadline.isExpired()) return false;
    exit = await readLaunchExit(device, launch, options());
  }
  if (!exit || exit === 'undecided') return false;
  const { pid, crashed, alivePids } = exit;
  if (alivePids.length === 0) return true;
  if (!crashed || alivePids.some((alive) => alive !== pid) || deadline.isExpired()) return false;
  const dialog = await readCrashDialogProcess(device, launch.packageName, options());
  return dialog.crashed?.pid === pid;
}

/** `undecided`: the read took too long to tell whether the process ended before the launch. */
async function readLaunchExit(
  device: DeviceInfo,
  launch: AndroidLaunch,
  options: ReadOptions,
): Promise<LaunchExit | 'undecided' | undefined> {
  const exitInfo = `dumpsys activity exit-info ${shellQuote(launch.packageName)}`;
  const script = `date '+%F %T.%3N' && am get-current-user && ${exitInfo} && echo @processes && ps -A -o UID,PID && echo @end`;
  const launchAgeMs = () => performance.now() - launch.launchedAtMs;
  const ageBeforeReadMs = launchAgeMs();
  const { stdout } = await runAndroidShell(device, [shellFragment(script)], options);
  const ageAfterReadMs = launchAgeMs();
  const [, clock = '', user, exits = '', processes = ''] =
    /^(.+)\n(\d+)\n([^]*)\n@processes\n([^]*)\n@end\s*$/.exec(stdout.replaceAll('\r', '')) ?? [];

  // The system lists the newest record of a user first.
  const latest = exits
    .split(/^\s*ApplicationExitInfo #\d+:$/m)
    .slice(1)
    .filter((record) => !record.includes('description=recoverable_crash'))
    .map((record) => EXIT_RECORD.exec(record))
    .find((record) => record === null || record[4] === user);
  if (!latest) return undefined;
  const [, endedAt = '', pid = '', uid, , reason = ''] = latest;
  // Without init in the list, the read does not show the processes of other users.
  if (!SELF_ENDED_REASONS.has(reason) || !/^ *0 +1$/m.test(processes)) return undefined;

  // The device read its clock at some time between the two launch ages.
  const endedBeforeReadMs = deviceTimeMs(clock) - deviceTimeMs(endedAt);
  if (!(endedBeforeReadMs >= 0 && endedBeforeReadMs <= ageAfterReadMs)) return undefined;
  if (endedBeforeReadMs > ageBeforeReadMs) return 'undecided';
  const alivePids = [...processes.matchAll(/^ *(\d+) +(\d+)$/gm)]
    .filter((line) => line[1] === uid)
    .map((line) => line[2] ?? '');
  return { pid, crashed: CRASH_REASONS.has(reason), alivePids };
}

/** NaN for an unreadable time, which no comparison accepts. */
function deviceTimeMs(time: string): number {
  return Date.parse(`${time.replace(' ', 'T')}Z`);
}
