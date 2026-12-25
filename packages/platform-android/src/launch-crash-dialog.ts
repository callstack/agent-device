import type { DeviceInfo } from '@agent-device/kernel/device';
import { shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { runAndroidShell, sleep } from './adb.ts';

/** `am start -W` of a healthy app usually returns before the first read. */
const CRASH_DIALOG_POLL_MS = 1_000;

const PROCESS_RECORD = /^ *\*[A-Z]+\* UID /m;
const STARTED_PROCESS = /^\d+ ProcessRecord\{\S+ [1-9]\d*:/;
/** `ProcessErrorStateRecord` prints the dialogs that the system itself holds for the process. */
const HELD_CRASH_DIALOG = /^ *mCrashing=true \[com\.android\.server\.am\.AppErrorDialog@/m;
/** Android 13 and later print how long ago the process started. */
const PROCESS_AGE =
  /\bstartElapsedTime=-(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?:(\d+)ms)?\s*$/m;

/**
 * Whether the system shows its crash dialog for the process of this launch. The proof is the
 * system's process record, never a window: the only process of the app started after the launch,
 * crashed, and waits for that dialog. Everything short of full proof answers false.
 */
export async function readAndroidLaunchCrashDialog(
  device: DeviceInfo,
  launch: Readonly<{ packageName: string; launchedAtMs: number }>,
  signal: AbortSignal,
): Promise<boolean> {
  const launchAgeMs = performance.now() - launch.launchedAtMs;
  const processes = `dumpsys activity processes ${shellQuote(launch.packageName)}`;
  const script = `am get-current-user && ${processes} && echo @end`;
  const { stdout } = await runAndroidShell(device, [shellFragment(script)], {
    signal,
    timeoutMs: 3_000,
  });
  const [, user, dump = ''] = /^(\d+)\n([^]*)\n@end\s*$/.exec(stdout.replaceAll('\r', '')) ?? [];
  const [record, ...others] = dump
    .split(PROCESS_RECORD)
    .slice(1)
    .filter((entry) => /^ *user #(\d+) /m.exec(entry)?.[1] === user);
  if (!record || others.length > 0) return false;
  return (
    STARTED_PROCESS.test(record) &&
    HELD_CRASH_DIALOG.test(record) &&
    processAgeMs(record) <= launchAgeMs
  );
}

/** NaN for a missing age, which no comparison accepts. */
function processAgeMs(record: string): number {
  const [age, ...parts] = PROCESS_AGE.exec(record) ?? [];
  if (!age) return Number.NaN;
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
 * launch waiting for as long as the system shows its crash dialog, so that proven state ends the
 * wait. Nothing else does: every other launch keeps its own result, error, and time limit.
 */
export async function launchUntilCrashDialog<T>(
  device: DeviceInfo,
  packageName: string,
  signal: AbortSignal,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<AndroidLaunchWait<T>> {
  const launch = { packageName, launchedAtMs: performance.now() };
  const crashed = new AbortController();
  const returned = new AbortController();
  const started = start(AbortSignal.any([signal, crashed.signal]))
    .then((answer): AndroidLaunchWait<T> => ({ kind: 'answered', answer }))
    .finally(() => returned.abort());
  const watched = waitForCrashDialog(device, launch, AbortSignal.any([signal, returned.signal]));
  const outcome = await Promise.race([
    started,
    watched.then(async (found): Promise<AndroidLaunchWait<T>> =>
      found ? { kind: 'crash-dialog' } : await started,
    ),
  ]);
  if (outcome.kind === 'crash-dialog') {
    crashed.abort();
    // The canceled launch must release its transport before the next command uses it.
    await started.catch(() => {});
  }
  return outcome;
}

async function waitForCrashDialog(
  device: DeviceInfo,
  launch: Parameters<typeof readAndroidLaunchCrashDialog>[1],
  signal: AbortSignal,
): Promise<boolean> {
  while (!signal.aborted) {
    await sleep(CRASH_DIALOG_POLL_MS, signal);
    if (signal.aborted) return false;
    // A failed read proves nothing, so the launch keeps its wait.
    if (await readAndroidLaunchCrashDialog(device, launch, signal).catch(() => false)) return true;
  }
  return false;
}
