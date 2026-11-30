import type { DeviceShutdownRuntimeDependencies } from '@agent-device/contracts/device-shutdown-runtime';
import type { TargetShutdownResult } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { normalizeError } from '@agent-device/kernel/errors';
import { awaitTestImeFlushWindow } from '../ime-state.ts';
import { rememberAndroidPixelDensity } from '../snapshot-capture.ts';

const SHUTDOWN_TIMEOUT_MS = 15_000;

export type AndroidShutdownRuntime = Readonly<{
  canShutdownTarget(device: DeviceInfo): boolean;
  shutdownTarget(device: DeviceInfo, signal: AbortSignal): Promise<TargetShutdownResult>;
}>;

export function createAndroidShutdownRuntime(
  dependencies: Pick<DeviceShutdownRuntimeDependencies, 'commands' | 'stateDir'>,
): AndroidShutdownRuntime {
  return Object.freeze({
    canShutdownTarget,
    shutdownTarget: async (device, signal) =>
      await shutdownAndroidTarget(dependencies, device, signal),
  });
}

export function canShutdownTarget(device: DeviceInfo): boolean {
  return device.platform === 'android' && device.kind === 'emulator';
}

async function shutdownAndroidTarget(
  dependencies: Pick<DeviceShutdownRuntimeDependencies, 'commands' | 'stateDir'>,
  device: DeviceInfo,
  signal: AbortSignal,
): Promise<TargetShutdownResult> {
  try {
    return await killAndroidTarget(dependencies, device, signal);
  } finally {
    // Another emulator can come up on this serial, so its density is read again.
    rememberAndroidPixelDensity(device, undefined);
  }
}

async function killAndroidTarget(
  { commands, stateDir }: Pick<DeviceShutdownRuntimeDependencies, 'commands' | 'stateDir'>,
  device: DeviceInfo,
  signal: AbortSignal,
): Promise<TargetShutdownResult> {
  if (device.booted === false) return stoppedTargetSuccess();

  signal.throwIfAborted();
  // Every kill of an emulator goes through here, so this is where the settings-provider flush
  // window is enforced for ALL kill paths — close --shutdown, the standalone shutdown command,
  // and any future caller. A restore recorded in this state dir, by this daemon or one that
  // has since restarted, postpones the kill until the provider has rewritten its file; an
  // abort cancels the kill rather than letting it land inside the window, and the record
  // stays for the retry to wait out the remainder.
  await awaitTestImeFlushWindow(stateDir, device.id, signal);
  signal.throwIfAborted();
  try {
    const result = await commands.run(
      {
        executable: 'adb',
        args: ['-s', device.id, 'emu', 'kill'],
        allowFailure: true,
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
      },
      signal,
    );
    signal.throwIfAborted();
    const exitCode = result.exitCode ?? -1;
    return {
      success: exitCode === 0,
      exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } catch (error) {
    signal.throwIfAborted();
    const normalized = normalizeError(error);
    return {
      success: false,
      exitCode: -1,
      stdout: '',
      stderr: normalized.message,
      error: normalized,
    };
  }
}

function stoppedTargetSuccess(): TargetShutdownResult {
  return { success: true, exitCode: 0, stdout: '', stderr: '' };
}
