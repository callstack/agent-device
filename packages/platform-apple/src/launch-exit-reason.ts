import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { redactDiagnosticData } from '@agent-device/kernel/redaction';
import { resolveAppLogRedactionPatterns } from '@agent-device/capture-kit/app-log-files';
import { redactAppLogTextsBounded } from '@agent-device/capture-kit/bounded-redaction';
import { resolveSimulatorAppContainerPath, scopeSimctlArgsForDevice } from './core/simctl.ts';
import { buildSimulatorAppHistoryPredicate } from './logs/log-predicate.ts';

/** Bounds the whole read. It took about 1.5 s in measurements (simulators of iOS 26.5 and 27.0). */
const EXIT_REASON_TIMEOUT_MS = 2_500;
const MAX_LOG_CHARS = 64 * 1024;
/** The source location that UIKit puts before the message of a failed launch check. */
const FAILURE_LOCATION = /^failure in .+? \([^()\s]+:\d+\) : /;

export type SimulatorLaunch = Readonly<{ appBundleId: string; launchedAtMs: number }>;
type ExitReasonHost = Pick<PlatformRuntimeHost, 'appleTools' | 'hostEnvironment'>;

/**
 * Why the app of this launch ended, as one redacted line. A fatal error is the last event that the
 * process logs, and a system library logs it without a subsystem. Any other last event, such as a
 * line of the app itself before `exit(0)`, gives no reason. A failed or late read gives none either.
 */
export async function readSimulatorExitReason(
  host: ExitReasonHost,
  device: DeviceInfo,
  launch: SimulatorLaunch,
  requestSignal: AbortSignal,
): Promise<string | undefined> {
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(EXIT_REASON_TIMEOUT_MS)]);
  const launchedAt = Date.now() - (performance.now() - launch.launchedAtMs);
  try {
    const patterns = resolveAppLogRedactionPatterns(host.hostEnvironment.env);
    const { appBundleId } = launch;
    const appPath = await resolveSimulatorAppContainerPath(
      host.appleTools,
      device,
      appBundleId,
      signal,
    );
    if (!appPath) return undefined;
    const args = scopeSimctlArgsForDevice(device, [
      'spawn',
      device.id,
      'log',
      'show',
      '--style',
      'ndjson',
      '--start',
      `@${Math.floor(launchedAt / 1000)}`,
      '--predicate',
      `eventType == logEvent AND ${buildSimulatorAppHistoryPredicate(appPath)}`,
    ]);
    const { stdout } = await host.appleTools.run(
      { tool: 'simctl', args, maxStdoutChars: MAX_LOG_CHARS },
      signal,
    );
    const line = fatalLine(stdout, appPath, launchedAt);
    if (!line) return undefined;
    const redacted = await redactAppLogTextsBounded(
      [{ text: `${line}\n`, complete: true }],
      patterns,
    );
    const reason = redacted?.[0]?.text.trim().replace(FAILURE_LOCATION, '');
    return signal.aborted || !reason ? undefined : redactDiagnosticData(reason);
  } catch {
    return undefined;
  }
}

function fatalLine(stdout: string, appPath: string, launchedAt: number): string | undefined {
  const last = stdout
    .split('\n')
    .filter((row) => row.includes('"eventMessage"'))
    .at(-1);
  if (!last) return undefined;
  const event = JSON.parse(last) as Record<string, unknown>;
  const { eventMessage, senderImagePath, subsystem, timestamp } = event;
  if (typeof eventMessage !== 'string' || typeof senderImagePath !== 'string') return undefined;
  if (subsystem || senderImagePath.startsWith(`${appPath}/`)) return undefined;
  // `--start` has a resolution of one second, so it can admit the previous launch.
  if (!(Date.parse(String(timestamp)) >= launchedAt)) return undefined;
  return eventMessage.trimStart().split('\n', 1)[0];
}
