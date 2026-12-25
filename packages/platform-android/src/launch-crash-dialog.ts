import type { DeviceInfo } from '@agent-device/kernel/device';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { runAndroidShell, sleep } from './adb.ts';

/** `am start -W` of a healthy app usually returns before the first read. */
const CRASH_DIALOG_POLL_MS = 1_000;

const RECORD_START = /^ *\*[A-Z]+\* UID /m;
/** The first two lines of `ProcessRecord.dump`: pid, process name and user. */
const RECORD_IDENTITY = /^\d+ ProcessRecord\{\S+ (\d+):(\S+)\/\S+\}\n +user #(\d+) /;
/** `ProcessErrorStateRecord` prints the dialogs that the system itself holds for the process. */
const HELD_CRASH_DIALOG = /^ *mCrashing=true \[com\.android\.server\.am\.AppErrorDialog@/m;
const PROCESS_AGE = /\bstartElapsedTime=-(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(\d+)ms\s*$/m;

/** `unsupported`: Android 12 and older print no process start time, so no read can prove a crash. */
type CrashDialogRead = 'proven' | 'unproven' | 'unsupported';
export type AndroidLaunch = Readonly<{ packageName: string; launchedAtMs: number }>;

/**
 * Whether the system shows its crash dialog for the process of this launch. The proof is the
 * system's process record, never a window: the app's main process is its only one, started after
 * the launch, crashed, and waits for that dialog.
 */
export async function readLaunchCrashDialog(
  device: DeviceInfo,
  launch: AndroidLaunch,
  options: Readonly<{ signal: AbortSignal; timeoutMs: number }>,
): Promise<CrashDialogRead> {
  const launchAgeMs = performance.now() - launch.launchedAtMs;
  // The process age counts until the dump, so the dump runs before anything else.
  const processes = `dumpsys activity processes ${shellQuote(launch.packageName)}`;
  const script = `${processes} && echo @user && am get-current-user && echo @end`;
  const { stdout } = await runAndroidShell(device, [shellFragment(script)], options);
  const [, dump = '', currentUser] =
    /^([^]*)\n@user\n(\d+)\n@end\s*$/.exec(stdout.replaceAll('\r', '')) ?? [];
  const records = dump.split(RECORD_START).slice(1).map(parseProcessRecord);
  if (records.some((record) => record?.started && !record.printsAge)) return 'unsupported';
  // A record that names no user can be the running app.
  const own = records.filter((record) => !record || record.user === currentUser);
  const [record] = own;
  return own.length === 1 &&
    record?.started &&
    record.name === launch.packageName &&
    record.holdsCrashDialog &&
    record.ageMs <= launchAgeMs
    ? 'proven'
    : 'unproven';
}

function parseProcessRecord(record: string) {
  const [identity, pid, name, user] = RECORD_IDENTITY.exec(record) ?? [];
  if (!identity) return undefined;
  return {
    name,
    user,
    started: pid !== '0',
    holdsCrashDialog: HELD_CRASH_DIALOG.test(record),
    printsAge: record.includes('startElapsedTime='),
    ageMs: processAgeMs(record),
  };
}

/** NaN for a missing or partial age, which no comparison accepts. */
function processAgeMs(record: string): number {
  const parts = PROCESS_AGE.exec(record)?.slice(1);
  if (!parts) return Number.NaN;
  const [days = 0, hours = 0, minutes = 0, seconds = 0, ms = 0] = parts.map((part) =>
    Number(part ?? 0),
  );
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000 + ms;
}

/** How a launch that waits for the first screen ended: it answered, or the app crashed before. */
type AndroidLaunchWait<T> =
  | Readonly<{ kind: 'answered'; answer: T }>
  | Readonly<{ kind: 'crash-dialog' }>;

/**
 * Runs one launch that waits for the app's first screen. A crash before that screen keeps the
 * launch waiting for as long as the system shows its crash dialog, so that proven state cancels
 * it. Nothing else does: every other launch keeps its own result, error, and time limit.
 */
export async function launchUntilCrashDialog<T>(
  device: DeviceInfo,
  packageName: string,
  signal: AbortSignal,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<AndroidLaunchWait<T>> {
  const launch = { packageName, launchedAtMs: performance.now() };
  const crashed = new AbortController();
  const settled = new AbortController();
  void cancelOnCrashDialog(device, launch, crashed, AbortSignal.any([signal, settled.signal]));
  try {
    const answer = await start(AbortSignal.any([signal, crashed.signal]));
    // A transport can answer its cancellation with a result, which says nothing about the launch.
    return crashed.signal.aborted ? { kind: 'crash-dialog' } : { kind: 'answered', answer };
  } catch (error) {
    if (!crashed.signal.aborted) throw error;
    return { kind: 'crash-dialog' };
  } finally {
    settled.abort();
  }
}

async function cancelOnCrashDialog(
  device: DeviceInfo,
  launch: AndroidLaunch,
  crashed: AbortController,
  signal: AbortSignal,
): Promise<void> {
  let read: CrashDialogRead = 'unproven';
  while (read === 'unproven') {
    await sleep(CRASH_DIALOG_POLL_MS, signal);
    if (signal.aborted) return;
    // A failed read proves nothing, so the launch keeps its wait.
    const options = { signal, timeoutMs: 3_000 };
    read = await readLaunchCrashDialog(device, launch, options).catch(() => 'unproven' as const);
  }
  if (read === 'proven' && !signal.aborted) crashed.abort();
}
