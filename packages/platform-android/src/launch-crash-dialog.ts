import type { DeviceInfo } from '@agent-device/kernel/device';
import { sleep } from './adb.ts';
import { readAndroidLaunchEnd, type AndroidLaunch } from './launch-ended.ts';

/** `am start -W` of a healthy app usually returns before the first read. */
const CRASH_DIALOG_POLL_MS = 1_000;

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
  crash: AbortController,
  signal: AbortSignal,
): Promise<void> {
  for (;;) {
    await sleep(CRASH_DIALOG_POLL_MS, signal);
    if (signal.aborted) return;
    // A failed read proves nothing, and an exit without the dialog does not keep a launch waiting.
    const end = await readAndroidLaunchEnd(device, launch, signal).catch(() => undefined);
    if (signal.aborted) return;
    if (end === 'crash-dialog') return crash.abort();
  }
}
