import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { deviceShellArgv, shellFragment } from '@agent-device/kernel/device-shell';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import { isUiAutomationHeldErrorType } from './snapshot-capture-failure-reason.ts';
import {
  ANDROID_SNAPSHOT_HELPER_PACKAGE,
  type AndroidAdbExecutor,
} from './snapshot-helper-types.ts';

const PROBE_TIMEOUT_MS = 2_000;
const INSTRUMENTATION_CLASS_RE = /mClass=ComponentInfo\{([\w.]+)\//g;

/**
 * The failure to throw after a helper run. When Android refused the helper UiAutomation, which one
 * client has at a time, it names that client if the device shows it. Instrumentation is listed; a
 * shell tool, such as `uiautomator events`, leaves no name. When only this helper's own package is
 * listed, or the list cannot be read, no other tool is blamed. Any other failure stays as it is.
 */
export async function nameAndroidUiAutomationHolder(
  adb: AndroidAdbExecutor,
  refusal: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!(refusal instanceof AppError) || !isUiAutomationHeldErrorType(refusal.details?.errorType)) {
    return refusal;
  }
  const running = await readRunningInstrumentation(adb, signal);
  signal?.throwIfAborted();
  const others = running?.filter((name) => name !== ANDROID_SNAPSHOT_HELPER_PACKAGE);
  const blame = running?.length === 0 || (others?.length ?? 0) > 0;
  const names = others?.length ? `. Running instrumentation: ${others.join(', ')}` : '';
  // The helper's message says the same with less detail, and the snapshot error would repeat it.
  const { helper: _helper, ...details } = refusal.details ?? {};
  return new AppError(
    refusal.code,
    blame
      ? `Another tool is using Android UiAutomation${names}`
      : 'Android UiAutomation is already in use',
    {
      ...details,
      androidCaptureFailureReason: 'ui-automation-held',
      hint: blame
        ? 'Android lets one tool use UiAutomation at a time. Stop the other tool or its test run, then retry.'
        : 'Android lets one client use UiAutomation at a time. Wait until the other client ends, then retry.',
    },
    refusal.cause,
  );
}

async function readRunningInstrumentation(
  adb: AndroidAdbExecutor,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  try {
    const dump = await adb(
      deviceShellArgv('adb', 'shell', [shellFragment('dumpsys activity processes')]),
      { timeoutMs: PROBE_TIMEOUT_MS, signal },
    );
    return [
      ...new Set(Array.from(dump.stdout.matchAll(INSTRUMENTATION_CLASS_RE), (match) => match[1]!)),
    ];
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_ui_automation_holder_unread',
      data: { error: normalizeError(error).message },
    });
    return undefined;
  }
}
