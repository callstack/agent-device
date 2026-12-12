import {
  deviceIdentity,
  deviceIdentityKey,
  type DeviceIdentity,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { AppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';

const DEFAULT_UNDURABLE_CLEANUP_TTL_MS = 5 * 60_000;

/** The host path of the unreadable record that made a start preflight refuse, for the operator log only. */
export type DurableCaptureStartRefusalReport = (blockingResourcePath: string) => void;

export type DurableCaptureAdmissionLedger = Readonly<{
  blockUndurableCleanup(device: DeviceInfo, reason: string): void;
  clearUndurableCleanup(device: DeviceInfo): void;
  assertStartAllowed(device: DeviceInfo): void;
  /**
   * The report a start preflight gives the unreadable record it refuses with. Absent on a ledger
   * whose owner has no operator-log sink, and then the refusal carries only what it always did.
   */
  onUnreadableStartRecord?: DurableCaptureStartRefusalReport;
}>;

export function createDurableCaptureAdmissionLedger(
  options: Readonly<{
    displayName: string;
    now?: () => number;
    undurableCleanupTtlMs?: number;
    onUndurableCleanupExpired?: (
      block: Readonly<{ device: DeviceIdentity; reason: string }>,
    ) => void;
    onUnreadableStartRecord?: DurableCaptureStartRefusalReport;
  }>,
): DurableCaptureAdmissionLedger {
  const now = options.now ?? Date.now;
  const ttlMs = options.undurableCleanupTtlMs ?? DEFAULT_UNDURABLE_CLEANUP_TTL_MS;
  const blocks = new Map<
    string,
    Readonly<{ device: DeviceIdentity; reason: string; expiresAt: number }>
  >();
  return Object.freeze({
    ...(options.onUnreadableStartRecord
      ? { onUnreadableStartRecord: options.onUnreadableStartRecord }
      : {}),
    blockUndurableCleanup(device: DeviceInfo, reason: string): void {
      const identity = deviceIdentity(device);
      blocks.set(deviceIdentityKey(identity), {
        device: identity,
        reason,
        expiresAt: now() + ttlMs,
      });
    },
    clearUndurableCleanup(device: DeviceInfo): void {
      blocks.delete(deviceIdentityKey(deviceIdentity(device)));
    },
    assertStartAllowed(device: DeviceInfo): void {
      const identityKey = deviceIdentityKey(deviceIdentity(device));
      const block = blocks.get(identityKey);
      if (!block) return;
      if (now() > block.expiresAt) {
        blocks.delete(identityKey);
        options.onUndurableCleanupExpired?.({ device: block.device, reason: block.reason });
        return;
      }
      throw new AppError(
        'COMMAND_FAILED',
        `The existing ${options.displayName.toLowerCase()} resource has process-local unconfirmed ownership`,
        {
          reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
          hint: `Do not start a replacement in this daemon process: ${block.reason}`,
        },
      );
    },
  });
}
