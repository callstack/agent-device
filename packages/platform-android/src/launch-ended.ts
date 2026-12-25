import type { DeviceInfo } from '@agent-device/kernel/device';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { Deadline } from '@agent-device/host-kit/retry';
import { runAndroidShell } from './adb.ts';

/** Bounds all reads of one question together. */
const LAUNCH_ENDED_TIMEOUT_MS = 3_000;
const MAX_EXIT_READS = 5;

/** `ApplicationExitInfo`: EXIT_SELF, CRASH, CRASH_NATIVE, ANR and INITIALIZATION_FAILURE. */
const SELF_ENDED_REASONS = new Set(['1', '4', '5', '6', '7']);
const CRASH_REASONS = new Set(['4', '5']);
/** Android 11 and 12 print one field per line, later versions print several. */
const EXIT_RECORD =
  /^\s*timestamp=(\S+ \S+)\s+pid=(\d+)\s+realUid=\d+\s+packageUid=(\d+)\s+definingUid=\d+\s+user=(\d+)\s+process=\S+\s+reason=(\d+)\s/;

/** The dialogs that the system itself holds for the process. Android 11 prints `mDebugging` first. */
const HELD_CRASH_DIALOG =
  /^ *(?:mDebugging=(?:true|false) )?mCrashing=true \[com\.android\.server\.am\.AppErrorDialog@/m;

export type AndroidLaunch = Readonly<{ packageName: string; launchedAtMs: number }>;
type RunScript = (script: string) => Promise<string>;

/**
 * How the system recorded that the app of this launch ended by itself: nothing of it runs, or only
 * the crashed main process that the system holds for its crash dialog. Everything short of full
 * proof answers undefined, such as a partial read.
 */
export async function readAndroidLaunchEnd(
  device: DeviceInfo,
  launch: AndroidLaunch,
  signal: AbortSignal,
): Promise<'exited' | 'crash-dialog' | undefined> {
  const deadline = Deadline.fromTimeoutMs(LAUNCH_ENDED_TIMEOUT_MS);
  const run: RunScript = async (script) => {
    const timeoutMs = deadline.remainingMs();
    // A shell timeout of zero would be no limit, and an empty answer proves nothing.
    if (timeoutMs === 0) return '';
    return (await runAndroidShell(device, [shellFragment(script)], { signal, timeoutMs })).stdout;
  };
  let exit = await readLaunchExit(run, launch);
  for (let reads = 1; exit && !exit.dated && reads < MAX_EXIT_READS; reads += 1) {
    const { record } = exit;
    exit = await readLaunchExit(run, launch);
    // Another process ended meanwhile, which says nothing about the first one.
    if (exit?.record !== record) return undefined;
  }
  if (!exit?.dated) return undefined;
  if (!exit.alive) return 'exited';
  return (await holdsCrashDialog(run, launch.packageName, exit)) ? 'crash-dialog' : undefined;
}

type LaunchExit = Readonly<{
  record: string;
  pid: string;
  user: string;
  /** The ended process still exists, which only a crash dialog explains. */
  alive: boolean;
  /** False when the read took too long to tell whether the process ended before the launch. */
  dated: boolean;
}>;

/** The newest exit of the app, unless it is older than the launch or the app runs. */
async function readLaunchExit(
  run: RunScript,
  launch: AndroidLaunch,
): Promise<LaunchExit | undefined> {
  const exitInfo = `dumpsys activity exit-info ${shellQuote(launch.packageName)}`;
  const script = `date '+%F %T.%3N' && am get-current-user && ${exitInfo} && echo @processes && ps -A -o UID,PID && echo @end`;
  const launchAgeMs = () => performance.now() - launch.launchedAtMs;
  const ageBeforeReadMs = launchAgeMs();
  const stdout = await run(script);
  const ageAfterReadMs = launchAgeMs();
  const [, clock = '', currentUser, exits = '', processes = ''] =
    /^(.+)\n(\d+)\n([^]*)\n@processes\n([^]*)\n@end\s*$/.exec(stdout.replaceAll('\r', '')) ?? [];

  // The system lists the newest record of a user first.
  const latest = exits
    .split(/^\s*ApplicationExitInfo #\d+:$/m)
    .slice(1)
    .filter((record) => !record.includes('description=recoverable_crash'))
    .map((record) => EXIT_RECORD.exec(record))
    .find((record) => record === null || record[4] === currentUser);
  if (!latest) return undefined;
  const [, endedAt = '', pid = '', uid, user = '', reason = ''] = latest;
  // Without init in the list, the read does not show the processes of other users.
  if (!SELF_ENDED_REASONS.has(reason) || !/^ *0 +1$/m.test(processes)) return undefined;
  const alivePids = [...processes.matchAll(/^ *(\d+) +(\d+)$/gm)]
    .filter((line) => line[1] === uid)
    .map((line) => line[2]);
  const alive = alivePids.length > 0;
  if (alive && !(CRASH_REASONS.has(reason) && alivePids.every((other) => other === pid))) {
    return undefined;
  }

  // The device read its clock at some time between the two launch ages.
  const endedBeforeReadMs = deviceTimeMs(clock) - deviceTimeMs(endedAt);
  if (!(endedBeforeReadMs >= 0 && endedBeforeReadMs <= ageAfterReadMs)) return undefined;
  const dated = endedBeforeReadMs <= ageBeforeReadMs;
  return { record: `${pid} ${endedAt}`, pid, user, alive, dated };
}

/**
 * Whether the app's only process is its crashed main process, held for the crash dialog. The proof
 * is the system's process record, never a window, which an app can imitate.
 */
async function holdsCrashDialog(
  run: RunScript,
  packageName: string,
  { pid, user }: LaunchExit,
): Promise<boolean> {
  const stdout = await run(`dumpsys activity processes ${shellQuote(packageName)}`);
  const [record, ...others] = stdout
    .split(/^ *\*[A-Z]+\* UID /m)
    .slice(1)
    // A record that names no user can be the running app.
    .filter((entry) => (/^.*\n +user #(\d+) /.exec(entry)?.[1] ?? user) === user);
  return (
    others.length === 0 &&
    record?.split('\n', 1)[0]?.includes(` ${pid}:${packageName}/`) === true &&
    HELD_CRASH_DIALOG.test(record)
  );
}

/** NaN for an unreadable time, which no comparison accepts. */
function deviceTimeMs(time: string): number {
  return Date.parse(`${time.replace(' ', 'T')}Z`);
}
