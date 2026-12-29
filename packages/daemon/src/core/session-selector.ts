import type { CommandFlags } from '@agent-device/contracts/command';
import { AppError } from '@agent-device/kernel/errors';
import type { SessionRef, SessionState } from './session-state.ts';
import {
  isApplePlatform,
  isIosFamily,
  isSerialAddressablePlatform,
  matchesDeviceNameSelector,
  matchesPlatformSelector,
} from '@agent-device/kernel/device';
import { parseSerialAllowlist } from '@agent-device/kernel/device-isolation';
import { buildSessionRecoveryHint, describeSessionDevice } from './session-recovery-hints.ts';

export type SessionSelectorConflictKey =
  | 'platform'
  | 'target'
  | 'udid'
  | 'serial'
  | 'device'
  | 'iosSimulatorDeviceSet'
  | 'androidDeviceAllowlist';

export type SessionSelectorConflict = {
  key: SessionSelectorConflictKey;
  value: string;
};

export function assertSessionSelectorMatches(ref: SessionRef, flags?: CommandFlags): void {
  const { address, session } = ref;
  const mismatches = listSessionSelectorConflicts(session, flags);
  if (mismatches.length === 0) return;

  const udidHint = describeDeviceUdidSelectorConflict(session, mismatches);
  throw new AppError(
    'INVALID_ARGS',
    `Session "${address}" is already bound to ${describeSessionDevice(session)}, but this request selected ${mismatches.map(formatSessionSelectorConflict).join(', ')}.` +
      (udidHint ? ` ${udidHint}` : ''),
    {
      session: address,
      conflicts: mismatches.map(formatSessionSelectorConflict),
      hint: buildSessionRecoveryHint(ref, 'selector-conflict', {
        // Only a platform disagreement is answered by another platform's implicit session; a device
        // or target disagreement is not, and suggesting it there sends the caller in circles.
        offersPlatformSession: mismatches.some((mismatch) => mismatch.key === 'platform'),
      }),
    },
  );
}

export function listSessionSelectorConflicts(
  session: SessionState,
  flags?: CommandFlags,
): SessionSelectorConflict[] {
  if (!flags) return [];

  const mismatches: SessionSelectorConflict[] = [];
  const device = session.device;

  const normalizedPlatform = flags.platform;
  if (normalizedPlatform && !matchesPlatformSelector(device, normalizedPlatform)) {
    mismatches.push({ key: 'platform', value: flags.platform! });
  }
  if (flags.target && flags.target !== (device.target ?? 'mobile')) {
    mismatches.push({ key: 'target', value: flags.target });
  }

  if (flags.udid && (!isApplePlatform(device.platform) || flags.udid !== device.id)) {
    mismatches.push({ key: 'udid', value: flags.udid });
  }

  if (
    flags.serial &&
    (!isSerialAddressablePlatform(device.platform) || flags.serial !== device.id)
  ) {
    mismatches.push({ key: 'serial', value: flags.serial });
  }

  if (flags.device && !matchesDeviceNameSelector(device, flags.device)) {
    mismatches.push({ key: 'device', value: flags.device });
  }

  if (flags.iosSimulatorDeviceSet) {
    const requestedSetPath = flags.iosSimulatorDeviceSet.trim();
    const sessionSetPath = device.simulatorSetPath?.trim();
    if (
      !isIosFamily(device) ||
      device.kind !== 'simulator' ||
      requestedSetPath !== sessionSetPath
    ) {
      mismatches.push({ key: 'iosSimulatorDeviceSet', value: flags.iosSimulatorDeviceSet });
    }
  }

  if (flags.androidDeviceAllowlist) {
    const allowlist = parseSerialAllowlist(flags.androidDeviceAllowlist);
    if (device.platform !== 'android' || !allowlist.has(device.id)) {
      mismatches.push({ key: 'androidDeviceAllowlist', value: flags.androidDeviceAllowlist });
    }
  }

  return mismatches;
}

/**
 * `--device` selects by name and `--udid` by ID (#3945). A `--device` conflict whose value is the
 * bound Apple device's UDID is the caller naming the right device with the wrong flag, so the
 * refusal says which flag takes that value instead of only rejecting it.
 */
export function describeDeviceUdidSelectorConflict(
  session: SessionState,
  conflicts: SessionSelectorConflict[],
): string | undefined {
  const device = session.device;
  if (!isIosFamily(device)) return undefined;
  const udidAsDevice = conflicts.some(
    (conflict) => conflict.key === 'device' && conflict.value === device.id,
  );
  if (!udidAsDevice) return undefined;
  return `--device selects a device by name; select this device by UDID with --udid ${device.id}.`;
}

export function formatSessionSelectorConflict(conflict: SessionSelectorConflict): string {
  return `${flagNameForConflictKey(conflict.key)}=${conflict.value}`;
}

function flagNameForConflictKey(key: SessionSelectorConflictKey): string {
  switch (key) {
    case 'iosSimulatorDeviceSet':
      return '--ios-simulator-device-set';
    case 'androidDeviceAllowlist':
      return '--android-device-allowlist';
    default:
      return `--${key}`;
  }
}
