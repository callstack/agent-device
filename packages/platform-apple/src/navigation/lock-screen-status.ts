import type { LockScreenState } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { runSimctlForDevice } from '../core/simctl-execution.ts';

/** SpringBoard's lock state: the notify key the runner's lock and unlock also verify against. */
const SPRINGBOARD_LOCK_STATE_NOTIFICATION = 'com.apple.springboard.lockstate';

const LOCK_STATE_READ_TIMEOUT_MS = 10_000;

/**
 * Reads SpringBoard's lock state inside one iOS simulator with `notifyutil -g`, which prints
 * `<name> <state>`. Any nonzero state is locked. The read sends nothing to the device and needs no
 * runner, so no app comes forward. Output without a state is an error, never unlocked.
 */
export async function readIosSimulatorLockScreenState(
  device: DeviceInfo,
  signal: AbortSignal | undefined,
): Promise<LockScreenState> {
  const { stdout } = await runSimctlForDevice(
    device,
    ['spawn', device.id, 'notifyutil', '-g', SPRINGBOARD_LOCK_STATE_NOTIFICATION],
    { signal, timeoutMs: LOCK_STATE_READ_TIMEOUT_MS },
  );
  const state = stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find((parts) => parts[0] === SPRINGBOARD_LOCK_STATE_NOTIFICATION)?.[1];
  if (state === undefined || !/^\d+$/.test(state)) {
    throw new AppError('COMMAND_FAILED', `Unable to read the lock state of ${device.name}`, {
      deviceId: device.id,
      dispatched: 'no',
      stdout,
      hint: 'Take a screenshot to see whether the lock screen is up.',
    });
  }
  return /^0+$/.test(state) ? 'unlocked' : 'locked';
}
