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

type CrashDialogRead = Readonly<{
  /** The app's main process, when it is the only one and the system holds its crash dialog. */
  crashed?: Readonly<{ pid: string; ageMs: number }>;
  /** Android 12 and older print no process start time. */
  printsAge: boolean;
}>;

/** Reads the system's process records, never a window, which an app can imitate. */
export async function readCrashDialogProcess(
  device: DeviceInfo,
  packageName: string,
  options: Readonly<{ signal: AbortSignal; timeoutMs: number }>,
): Promise<CrashDialogRead> {
  // The process age counts until the dump, so the dump runs before anything else.
  const processes = `dumpsys activity processes ${shellQuote(packageName)}`;
  const script = `${processes} && echo @user && am get-current-user && echo @end`;
  const { stdout } = await runAndroidShell(device, [shellFragment(script)], options);
  const [, dump = '', currentUser] =
    /^([^]*)\n@user\n(\d+)\n@end\s*$/.exec(stdout.replaceAll('\r', '')) ?? [];
  const records = dump.split(RECORD_START).slice(1).map(parseProcessRecord);
  const printsAge = !records.some((record) => record && record.pid !== '0' && !record.printsAge);
  // A record that names no user can be the running app.
  const own = records.filter((record) => !record || record.user === currentUser);
  const [record] = own;
  const crashed =
    own.length === 1 &&
    record?.pid !== '0' &&
    record?.name === packageName &&
    record.holdsCrashDialog;
  return crashed ? { crashed: record, printsAge } : { printsAge };
}

function parseProcessRecord(record: string) {
  const [, pid, name, user] = RECORD_IDENTITY.exec(record) ?? [];
  if (!pid) return undefined;
  return {
    pid,
    name,
    user,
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

/** Cancels the launch once the process that holds the crash dialog started after the launch. */
async function cancelOnCrashDialog(
  device: DeviceInfo,
  launch: Readonly<{ packageName: string; launchedAtMs: number }>,
  crash: AbortController,
  signal: AbortSignal,
): Promise<void> {
  for (;;) {
    await sleep(CRASH_DIALOG_POLL_MS, signal);
    if (signal.aborted) return;
    const launchAgeMs = performance.now() - launch.launchedAtMs;
    const options = { signal, timeoutMs: 3_000 };
    // A failed read proves nothing, so the launch keeps its wait.
    const read = await readCrashDialogProcess(device, launch.packageName, options).catch(() => {});
    if (signal.aborted || read?.printsAge === false) return;
    if (read?.crashed && read.crashed.ageMs <= launchAgeMs) return crash.abort();
  }
}
