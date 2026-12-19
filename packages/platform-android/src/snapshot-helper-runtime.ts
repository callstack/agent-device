import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { normalizeError } from '@agent-device/kernel/errors';
import { sleep } from './adb.ts';
import type { AndroidAdbExecutor } from './adb-executor.ts';
import type { AndroidSnapshotHelperOutput } from './snapshot-helper-types.ts';
import type { AndroidSnapshotHelperInstallCheck } from './snapshot-helper-install.ts';
import { stopAndroidSnapshotHelperRuntime } from './snapshot-helper-retirement.ts';
import { isAndroidSnapshotHelperStartFailure } from './snapshot-helper-capture.ts';

const HELPER_RUNTIME_RESET_DELAY_MS = 150;

/** A cancelled `signal` ends the reset early; the caller decides what a cancellation answers. */
export async function resetAndroidSnapshotHelperRuntime(params: {
  revision?: AbortSignal;
  adb: AndroidAdbExecutor;
  packageName: string;
  signal?: AbortSignal;
}): Promise<void> {
  await stopAndroidSnapshotHelperRuntime(params);
  if (params.revision?.aborted) return;
  await sleep(HELPER_RUNTIME_RESET_DELAY_MS, params.signal);
  // A cancelled reset may have cut the force-stop or the settle short, so it does not report one.
  if (params.signal?.aborted) return;
  emitDiagnostic({
    level: 'debug',
    phase: 'android_snapshot_helper_runtime_reset',
    data: { packageName: params.packageName },
  });
}

/**
 * Runs a one-shot helper capture. Right after a boot or a `/data` restore, the system can refuse to
 * start a current helper once and start it on the next run (#4109). When no session was ready for
 * this capture and the system refused the start, nothing ran on the device, so the helper gets
 * exactly one more start after a runtime reset. Any other failure is the answer.
 */
export async function captureRetryingRefusedAndroidSnapshotHelperStart(params: {
  capture: () => Promise<AndroidSnapshotHelperOutput>;
  /** Forgotten before the retry, so the second start checks the install again. */
  installCheck: AndroidSnapshotHelperInstallCheck;
  sessionReady: boolean;
  adb: AndroidAdbExecutor;
  packageName: string;
  signal?: AbortSignal;
}): Promise<AndroidSnapshotHelperOutput> {
  try {
    return await params.capture();
  } catch (error) {
    params.signal?.throwIfAborted();
    if (
      params.sessionReady ||
      params.installCheck.failed() ||
      !isAndroidSnapshotHelperStartFailure(error)
    )
      throw error;
    emitDiagnostic({
      level: 'warn',
      phase: 'android_snapshot_helper_start_retry',
      data: { instrumentation: normalizeError(error).details?.instrumentation },
    });
    const revision = params.installCheck.revision();
    await resetAndroidSnapshotHelperRuntime({ ...params, revision });
    params.signal?.throwIfAborted();
    revision?.throwIfAborted();
    params.installCheck.forget();
    return await params.capture();
  }
}
