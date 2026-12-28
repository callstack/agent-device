import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { redactDiagnosticData } from '@agent-device/kernel/redaction';
import { resolveAppLogRedactionPatterns } from '@agent-device/capture-kit/app-log-files';
import { redactAppLogTextsBounded } from '@agent-device/capture-kit/bounded-redaction';
import { Deadline } from '@agent-device/host-kit/retry';
import { scopeSimctlArgsForDevice } from './core/simctl.ts';

/** Bounds the whole read. The log query took 1.3-2.1 s on simulators of iOS 26.5 and 27.0. */
const EXIT_REASON_TIMEOUT_MS = 2_500;
/** The read is optional, so a request with less time left keeps it for its other work. */
const MIN_REQUEST_REMAINING_MS = 5_000;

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
  { device, scope: { signal } }: Readonly<{ device: DeviceInfo; scope: { signal: AbortSignal } }>,
  pid: number,
  requestDeadlineAtMs = Infinity,
): Promise<string | undefined> {
  if (requestDeadlineAtMs - Date.now() < MIN_REQUEST_REMAINING_MS) return undefined;
  const deadline = Deadline.fromTimeoutMs(EXIT_REASON_TIMEOUT_MS);
  try {
    const patterns = resolveAppLogRedactionPatterns(host.hostEnvironment.env);
    const predicate = `processIdentifier == ${pid} AND (${FATAL_EVENT})`;
    const query = ['log', 'show', '--style', 'ndjson', '--last', '1m', '--predicate', predicate];
    const args = scopeSimctlArgsForDevice(device, ['spawn', device.id, ...query]);
    const { stdout } = await host.appleTools.run(
      { tool: 'simctl', args, timeoutMs: deadline.remainingMs() },
      signal,
    );
    // Without a match, the only row is a summary that has no message.
    const event = JSON.parse(stdout.split('\n', 1)[0]!) as Record<string, unknown>;
    if (typeof event.eventMessage !== 'string') return undefined;
    let line = event.eventMessage.split(/[\r\n\u2028\u2029]/, 1)[0]!;
    // A pattern can end with the line break, a space or `$`. The last pass gets the text that is shown.
    for (const form of [() => `${line}\n`, () => line, () => line.trim()]) {
      if (signal.aborted || deadline.isExpired()) return undefined;
      const job = { text: form(), complete: false };
      const redacted = await redactAppLogTextsBounded([job], patterns, deadline.remainingMs());
      if (!redacted) return undefined;
      line = redacted[0]!.text.split('\n', 1)[0]!;
    }
    return redactDiagnosticData(line);
  } catch {
    return undefined;
  }
}
