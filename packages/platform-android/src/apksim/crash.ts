import path from 'node:path';
import { lstatIfPresent, readFileIdentity } from '@agent-device/host-kit/file';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { apksimDirectoryStat, controlUnavailable, instanceRoot } from './control.ts';

const APKSIM_CRASH_REASONS = {
  // The app crashed on APKSim. `details.crashReportPath` names the report, which can hold typed text.
  appCrashed: { reason: 'android_apksim_app_crashed' },
} as const satisfies ReasonTable<'android apksim'>;

export type CrashReport = { path: string; identity: string | undefined };

/**
 * The latest report of the instance. It outlives later launches, so compare its identity with the
 * one read before a launch to learn whether that run wrote it. APKSim writes none when a signal
 * kills the app before its crash handler is ready.
 */
export function readCrashReport(instance: string): CrashReport | undefined {
  const root = instanceRoot(instance);
  const report = path.join(root, 'last_crash.txt');
  const stat = lstatIfPresent(report);
  if (!stat?.isFile() || stat.uid !== apksimDirectoryStat(root)?.uid) return undefined;
  return { path: report, identity: readFileIdentity(report) };
}

export function crashNotice(crashReportPath: string, packageName: string) {
  return {
    message: 'The app crashed on apksim.',
    hint: `Read the crash report at ${crashReportPath}. Then run open ${packageName} to start the app again.`,
  };
}

/** Names only the path. The report repeats log lines and exception text of the app. */
export function appCrashed(
  crashReportPath: string,
  packageName: string,
  commandError?: unknown,
): AppError {
  const { message, hint } = crashNotice(crashReportPath, packageName);
  return new AppError('COMMAND_FAILED', message, {
    reason: APKSIM_CRASH_REASONS.appCrashed.reason,
    crashReportPath,
    hint,
    ...(commandError === undefined
      ? {}
      : { dispatched: controlUnavailable(commandError) ? 'no' : 'unknown' }),
  });
}
