import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { deviceShellArgv, shellFragment } from '@agent-device/kernel/device-shell';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import {
  ANDROID_SNAPSHOT_HELPER_PACKAGE,
  type AndroidAdbExecutor,
} from './snapshot-helper-types.ts';

const PROBE_TIMEOUT_MS = 2_000;
const HOLDER_DUMPS = shellFragment('dumpsys accessibility; dumpsys activity processes');
// Android 10 and older print it in the middle of the user state line.
const HELD_RE = /\bUi Automation\[/;
const INSTRUMENTATION_CLASS_RE = /mClass=ComponentInfo\{([\w.]+)\//g;

/**
 * The failure to report when another tool is connected to UiAutomation, which Android gives to one
 * client at a time; `undefined` when none is, or when the device does not say. Ask only after this
 * helper stopped, because the dump does not tell whose connection it shows. A tool that runs as
 * instrumentation is named; a shell one, such as `uiautomator events`, leaves no name.
 */
export async function readAndroidUiAutomationHeldError(
  adb: AndroidAdbExecutor,
  options: { signal?: AbortSignal; cause: unknown },
): Promise<AppError | undefined> {
  const dump = await adb(deviceShellArgv('adb', 'shell', [HOLDER_DUMPS]), {
    allowFailure: true,
    timeoutMs: PROBE_TIMEOUT_MS,
    signal: options.signal,
  }).catch((error: unknown) => {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_ui_automation_holder_unread',
      data: { error: normalizeError(error).message },
    });
    return undefined;
  });
  if (!dump || !HELD_RE.test(dump.stdout)) return undefined;
  const holders = [
    ...new Set(Array.from(dump.stdout.matchAll(INSTRUMENTATION_CLASS_RE), (match) => match[1]!)),
  ].filter((name) => name !== ANDROID_SNAPSHOT_HELPER_PACKAGE);
  return new AppError(
    'COMMAND_FAILED',
    holders.length > 0
      ? `Another tool is using Android UiAutomation. Running instrumentation: ${holders.join(', ')}`
      : 'Another tool is using Android UiAutomation',
    {
      androidCaptureFailureReason: 'ui-automation-held',
      hint: 'Android lets one tool use UiAutomation at a time. Stop the other tool or its test run, then retry.',
    },
    options.cause,
  );
}
