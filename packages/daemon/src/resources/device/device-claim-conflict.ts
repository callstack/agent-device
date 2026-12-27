import { GENERIC_IN_USE_MESSAGE } from '../../core/session-recovery-hints.ts';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import {
  isApplePlatform,
  publicPlatformString,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import {
  INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE,
  abandonedDeviceClaimReleaseCommand,
  claimFileNameMatchesDeviceSelector,
  deviceClaimOwnerCannotRelease,
  deviceClaimRequiresStaleInspection,
  type DeviceClaim,
  type DeviceClaimClassification,
  type InspectedDeviceClaim,
} from '@agent-device/daemon-contracts/device-claims';
import { errorResponse } from '@agent-device/kernel/contracts';
import {
  DEVICE_CLAIM_CONFLICT_REASONS,
  type DeviceClaimConflictReason,
} from '@agent-device/contracts/device';

export function buildDeviceClaimInspectionCommand(
  device: DeviceInfo,
  conflict: Pick<InspectedDeviceClaim, 'claim' | 'classification'> & { fileName?: string },
  subcommand: 'status' | 'release' = 'status',
): string {
  const held = conflict.claim;
  const publicPlatform = held
    ? publicPlatformString({
        platform: held.device.family,
        appleOs: held.device.appleOs,
      })
    : publicPlatformString(device);
  if (
    subcommand === 'status' &&
    !held &&
    conflict.fileName &&
    !claimFileNameMatchesDeviceSelector(conflict.fileName, device.id, publicPlatform)
  ) {
    return 'agent-device device status';
  }
  const selector = isApplePlatform(device.platform) ? '--udid' : '--serial';
  return [
    `agent-device device ${subcommand}`,
    `--platform ${shellQuoteIfNeeded(publicPlatform)}`,
    // The held claim names the device in the way: the host itself, or one of its app devices.
    `${selector} ${shellQuoteIfNeeded(held?.device.id ?? device.id)}`,
    ...(subcommand === 'release' || deviceClaimRequiresStaleInspection(conflict.classification)
      ? ['--stale']
      : []),
  ].join(' ');
}

type CanNameClaimOwner = (owner: DeviceClaim) => boolean;

/**
 * The single construction of the foreign-claim refusal. `open` returns it as a
 * response; the request-scope binding seam throws it, because a
 * `transient-exclusive` command must never receive device operations at all.
 */
export function deviceClaimConflictError(
  device: DeviceInfo,
  conflict: InspectedDeviceClaim,
  canNameOwner: CanNameClaimOwner,
): AppError {
  const held = conflict.claim;
  const owner = held && canNameOwner(held) ? held : undefined;
  // A provably dead owner and an abandoned claim have an exact recovery. Everything else gets
  // inspection, never a mutation.
  const releaseCommand =
    conflict.classification === 'abandoned' && owner
      ? abandonedDeviceClaimReleaseCommand(owner, shellQuoteIfNeeded)
      : undefined;
  const recoveryCommand =
    releaseCommand ??
    buildDeviceClaimInspectionCommand(
      device,
      conflict,
      deviceClaimOwnerCannotRelease(conflict.classification) ? 'release' : 'status',
    );
  return new AppError('DEVICE_IN_USE', buildDeviceClaimConflictMessage(device, conflict, owner), {
    reason: conflictReason(conflict.classification),
    classification: conflict.classification,
    deviceKey: conflict.deviceKey,
    ...(owner
      ? {
          owner: {
            session: owner.session,
            workspace: owner.workspace,
            stateDir: owner.stateDir,
          },
        }
      : {}),
    ...buildDeviceClaimDiagnosticDetails(conflict),
    recovery: { command: recoveryCommand },
    hint: releaseCommand
      ? `Release the claim with: ${releaseCommand} (this also ends a session of that name on this device)`
      : buildDeviceClaimConflictHint(conflict, recoveryCommand),
    retriable: false,
    dispatched: 'no',
  });
}

function buildDeviceClaimConflictMessage(
  device: DeviceInfo,
  conflict: InspectedDeviceClaim,
  owner: DeviceClaim | undefined,
): string {
  if (owner) {
    const publicPlatform = publicPlatformString({
      platform: owner.device.family,
      appleOs: owner.device.appleOs,
    });
    if (conflict.classification === 'abandoned')
      return `${publicPlatform} device ${owner.device.id} is still claimed after an operation of session "${owner.session}" in workspace "${owner.workspace}" failed. No session holds it.`;
    return `${publicPlatform} device ${owner.device.id} is owned by session "${owner.session}" in workspace "${owner.workspace}".`;
  }
  return conflict.claim
    ? GENERIC_IN_USE_MESSAGE
    : `${device.name} has an ownership claim that could not be verified.`;
}

function buildDeviceClaimDiagnosticDetails(
  conflict: InspectedDeviceClaim,
): Record<string, unknown> {
  if (conflict.classification === 'inconsistent') {
    return {
      ...(conflict.filePath ? { filePath: conflict.filePath } : {}),
      ...(conflict.error ? { decodeError: conflict.error } : {}),
      manualRecovery: INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE,
    };
  }
  if (conflict.classification === 'unknown' && conflict.error) {
    return {
      ...(conflict.filePath ? { filePath: conflict.filePath } : {}),
      decodeError: conflict.error,
    };
  }
  return {};
}

function buildDeviceClaimConflictHint(
  conflict: InspectedDeviceClaim,
  recoveryCommand: string,
): string {
  if (deviceClaimOwnerCannotRelease(conflict.classification)) {
    return `The recorded owner can no longer release this device; settle its resources and release the claim with: ${recoveryCommand}`;
  }
  if (conflict.classification === 'inconsistent') {
    return [
      `Inspect the claim record with \`${recoveryCommand}\`.`,
      conflict.filePath ? `Claim file: ${conflict.filePath}.` : null,
      conflict.error ? `Decode error: ${conflict.error}.` : null,
      INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE,
    ]
      .filter((part): part is string => Boolean(part))
      .join(' ');
  }
  if (conflict.classification === 'unknown' && conflict.error) {
    return [
      `Inspect the claim record with \`${recoveryCommand}\`.`,
      conflict.filePath ? `Claim path: ${conflict.filePath}.` : null,
      `Read error: ${conflict.error}.`,
    ]
      .filter((part): part is string => Boolean(part))
      .join(' ');
  }
  return `Inspect the owner with: ${recoveryCommand}`;
}

export function buildDeviceClaimConflictError(
  device: DeviceInfo,
  conflict: InspectedDeviceClaim,
  canNameOwner: CanNameClaimOwner,
): DaemonResponse {
  return claimRefusalResponse(deviceClaimConflictError(device, conflict, canNameOwner));
}

function claimRefusalResponse(error: AppError): DaemonResponse {
  const { hint, retriable, ...details } = error.details ?? {};
  return errorResponse(error.code, error.message, details, { hint, retriable });
}

function conflictReason(classification: DeviceClaimClassification): DeviceClaimConflictReason {
  switch (classification) {
    case 'live':
    case 'abandoned':
      return DEVICE_CLAIM_CONFLICT_REASONS.liveOwner.reason;
    case 'owner-process-dead':
    case 'owner-daemon-superseded':
      return DEVICE_CLAIM_CONFLICT_REASONS.recoveryPending.reason;
    case 'owner-process-reused':
    case 'owner-state-dir-gone':
    case 'unknown':
    case 'inconsistent':
      return DEVICE_CLAIM_CONFLICT_REASONS.ownerUncertain.reason;
  }
}
