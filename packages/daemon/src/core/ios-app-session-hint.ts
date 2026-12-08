import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { DaemonPlatformServices } from './platform-services.ts';

/**
 * Enriches the "Run open first" SESSION_NOT_FOUND hint with the exact runnable
 * command when the target simulator runs exactly one app.
 */
// Wire-level details are redacted before send (packages/kernel/src/redaction.ts),
// which silently truncates any string field over 400 chars — a truncated
// mid-command hint is a worse failure mode than the generic default (it looks
// actionable but isn't). A long --ios-simulator-device-set path (the
// bench-clone case) can push the composed hint past that, so this stays
// comfortably under it and falls back rather than risk truncation.
const MAX_HINT_LENGTH = 350;

export async function buildIosOpenCommandHint(
  device: DeviceInfo,
  platformServices: DaemonPlatformServices,
  sessionAddress: string | undefined,
): Promise<string | undefined> {
  if (!isIosFamily(device) || device.kind !== 'simulator') return undefined;

  const resolved = await platformServices.appleSessionObservation.resolveSoleForegroundApp({
    deviceId: device.id,
    simulatorSetPath: device.simulatorSetPath,
  });
  if (!resolved) return undefined;

  const command = buildIosOpenCommand(resolved.device, resolved.app.bundleId, sessionAddress);
  const hint =
    `${resolved.app.bundleId} is the only app running on "${resolved.device.name}". ` +
    `Run: ${command}`;
  return hint.length <= MAX_HINT_LENGTH ? hint : undefined;
}

/**
 * The refusal message for an iOS capture without an app session: it carries the open command for
 * the target device, or names only the step when that command would pass the wire bound.
 */
export function formatIosOpenFirstMessage(
  command: string,
  device: DeviceInfo,
  sessionAddress: string | undefined,
): string {
  const message = `iOS ${command} requires an active app session on the target device. Run open first`;
  const withCommand = `${message}: ${buildIosOpenCommand(device, '<app>', sessionAddress)}`;
  return withCommand.length <= MAX_HINT_LENGTH ? withCommand : `${message}.`;
}

// Always pins --udid, so the printed command reaches the capture's target device even when
// several simulators are booted. --ios-simulator-device-set is echoed back whenever the device
// carries one: a custom device set (the bench-clone case) is otherwise invisible to a fresh CLI
// invocation. `sessionAddress` is the SessionRef address, never SessionState.name: an implicit
// cwd-scoped session is named `default` but addressed as `cwd:<hash>:default`.
function buildIosOpenCommand(
  device: DeviceInfo,
  app: string,
  sessionAddress: string | undefined,
): string {
  const deviceSetFlag = device.simulatorSetPath
    ? ` --ios-simulator-device-set ${shellQuoteIfNeeded(device.simulatorSetPath)}`
    : '';
  const sessionFlag = sessionAddress ? ` --session ${shellQuoteIfNeeded(sessionAddress)}` : '';
  return `agent-device open ${app} --platform ios --udid ${device.id}${deviceSetFlag}${sessionFlag}`;
}
