import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { deviceShellArgv } from '@agent-device/kernel/device-shell';
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import type { AndroidAdbExecutor } from './snapshot-helper-types.ts';

const lockedOrientationsSlot = Symbol('androidLockedOrientations');
const lockedOrientations = (): Map<string, string> =>
  runtimeSlot(lockedOrientationsSlot, () => new Map<string, string>());

/** Records the locked `user_rotation` index so ending a helper re-applies it. */
export function setAndroidLockedOrientation(deviceKey: string, userRotation: string): void {
  lockedOrientations().set(deviceKey, userRotation);
}

/** Clears any recorded orientation lock (for `orientation auto` or before replacing the lock). */
export function clear(deviceKey: string): void {
  lockedOrientations().delete(deviceKey);
}

/** Drops all recorded orientation locks when helper sessions reset. */
export function clearAll(): void {
  lockedOrientations().clear();
}

/** Re-applies the device's locked rotation after a UiAutomation helper ends. */
export async function restore(
  deviceKey: string,
  adb: AndroidAdbExecutor,
  signal?: AbortSignal,
): Promise<void> {
  const userRotation = lockedOrientations().get(deviceKey);
  if (userRotation === undefined) return;
  try {
    await adb(
      deviceShellArgv('adb', 'shell', ['settings', 'put', 'system', 'accelerometer_rotation', '0']),
      { allowFailure: false, signal },
    );
    await adb(
      deviceShellArgv('adb', 'shell', ['settings', 'put', 'system', 'user_rotation', userRotation]),
      { allowFailure: false, signal },
    );
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_orientation_restore_failed',
      data: {
        deviceKey,
        detail: error instanceof Error ? error.message : String(error),
      },
    });
  }
}
