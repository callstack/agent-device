import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { redactDiagnosticData } from '@agent-device/kernel/redaction';
import { resolveAppLogRedactionPatterns } from '@agent-device/capture-kit/app-log-files';
import { redactAppLogTextsBounded } from '@agent-device/capture-kit/bounded-redaction';
import { Deadline } from '@agent-device/host-kit/retry';
import { scopeSimctlArgsForDevice } from './core/simctl.ts';

/** Bounds the whole read. The log query took 1.3-2.1 s on simulators of iOS 26.5 and 27.0. */
const EXIT_REASON_TIMEOUT_MS = 2_500;

/**
 * What the system logs only when it ends the process: Objective-C, Swift and UIKit each state it in
 * their own library. The sender of a line that the app logs is never one of these images.
 */
const FATAL_EVENT = [
  '(senderImagePath == "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation" AND eventMessage BEGINSWITH "*** Terminating app due to uncaught exception ")',
  '(senderImagePath == "/usr/lib/swift/libswiftCore.dylib" AND eventMessage CONTAINS ": Fatal error")',
  '(senderImagePath == "/System/Library/PrivateFrameworks/UIKitCore.framework/UIKitCore" AND eventMessage CONTAINS " : Application failed to launch: ")',
].join(' OR ');

/** The fatal error that the system logged for this process, as one redacted line. */
export async function readSimulatorExitReason(
  host: Pick<PlatformRuntimeHost, 'appleTools' | 'hostEnvironment'>,
  device: DeviceInfo,
  pid: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  const deadline = Deadline.fromTimeoutMs(EXIT_REASON_TIMEOUT_MS);
  try {
    const patterns = resolveAppLogRedactionPatterns(host.hostEnvironment.env);
    const redact = async (text: string, complete: boolean) =>
      (await redactAppLogTextsBounded([{ text, complete }], patterns, deadline.remainingMs()))?.[0]
        ?.text;
    const predicate = `processIdentifier == ${pid} AND (${FATAL_EVENT})`;
    const query = ['log', 'show', '--style', 'ndjson', '--last', '5m', '--predicate', predicate];
    const args = scopeSimctlArgsForDevice(device, ['spawn', device.id, ...query]);
    const { stdout } = await host.appleTools.run(
      { tool: 'simctl', args, timeoutMs: EXIT_REASON_TIMEOUT_MS },
      signal,
    );
    // Without a match, the only row is a summary that has no message.
    const { eventMessage } = JSON.parse(stdout.split('\n', 1)[0]!) as { eventMessage?: string };
    const logged = eventMessage && (await redact(`${eventMessage}\n`, true));
    const line = logged && logged.trim().split('\n', 1)[0];
    // The rules also meet the exact text that is shown, for a pattern that ends with `$`.
    return line ? await redact(redactDiagnosticData(line), false) : undefined;
  } catch {
    return undefined;
  }
}
