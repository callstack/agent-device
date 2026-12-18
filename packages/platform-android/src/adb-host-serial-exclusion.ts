import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

const HOST_SERIAL_EXCLUSION_REASONS = {
  // A managed route published this serial on the host adb server and still owns it.
  heldByProvider: { reason: 'android-host-serial-held-by-provider' },
} as const satisfies ReasonTable<'android host serial'>;

const excludedSerialsSlot = Symbol('androidExcludedHostSerials');
const excludedSerials = (): Map<string, number> =>
  runtimeSlot(excludedSerialsSlot, () => new Map<string, number>());

/**
 * Keeps a serial that a managed route publishes on the host adb server, such as a provider tunnel,
 * out of host discovery and host use until the returned release runs. The owner excludes the serial
 * before it connects the endpoint and releases it after the disconnect, so no host caller can select
 * the device in between: a host caller has no authority over the lease behind it.
 */
export function excludeAndroidHostSerial(serial: string): () => void {
  const exclusions = excludedSerials();
  exclusions.set(serial, (exclusions.get(serial) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (exclusions.get(serial) ?? 1) - 1;
    if (count > 0) exclusions.set(serial, count);
    else exclusions.delete(serial);
  };
}

export function isAndroidHostSerialExcluded(serial: string): boolean {
  return excludedSerials().has(serial);
}

export function assertAndroidHostSerialAvailable(serial: string): void {
  if (!isAndroidHostSerialExcluded(serial)) return;
  throw new AppError(
    'DEVICE_IN_USE',
    `Android device ${serial} belongs to a provider session and is not available to host commands.`,
    {
      reason: HOST_SERIAL_EXCLUSION_REASONS.heldByProvider.reason,
      serial,
      hint: 'Run commands for this device through the provider session that owns it.',
    },
  );
}
