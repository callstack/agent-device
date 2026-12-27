import type { DeviceShutdownRuntimeDependencies } from '@agent-device/contracts/device-shutdown-runtime';
import type { TargetShutdownResult } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { sleep } from '@agent-device/host-kit/retry';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import { androidAdbResultError } from '../adb-failure.ts';
import { awaitTestImeFlushWindow } from '../ime-state.ts';

const SHUTDOWN_TIMEOUT_MS = 15_000;
const DISCONNECT_POLL_MS = 100;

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
    if (exitCode === 0) await waitForEmulatorDisconnect(commands, device.id, signal);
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

async function waitForEmulatorDisconnect(
  commands: DeviceShutdownRuntimeDependencies['commands'],
  serial: string,
  signal: AbortSignal,
): Promise<void> {
  const deadline = performance.now() + SHUTDOWN_TIMEOUT_MS;
  let remainingMs = SHUTDOWN_TIMEOUT_MS;
  let lastProbeFailure: AppError | undefined;
  while (remainingMs > 0) {
    const observation = await probeEmulatorDisconnect(commands, serial, remainingMs, signal);
    if (observation === 'disconnected') return;
    lastProbeFailure = observation;
    remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs <= 0) break;
    await sleep(Math.min(remainingMs, DISCONNECT_POLL_MS), signal);
    remainingMs = Math.floor(deadline - performance.now());
  }
  if (lastProbeFailure) throw lastProbeFailure;
  throw new AppError('COMMAND_FAILED', 'Android emulator did not disconnect after shutdown', {
    serial,
  });
}

async function probeEmulatorDisconnect(
  commands: DeviceShutdownRuntimeDependencies['commands'],
  serial: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<'disconnected' | AppError | undefined> {
  signal.throwIfAborted();
  const result = await commands.run(
    { executable: 'adb', args: ['-s', serial, 'get-state'], allowFailure: true, timeoutMs },
    signal,
  );
  signal.throwIfAborted();
  if (result.exitCode === 0) return undefined;

  const failure = androidAdbResultError(
    'Could not confirm Android emulator disconnected',
    { ...result, exitCode: result.exitCode ?? -1 },
    { serial },
  );
  const reason = failure.details?.adbFailure;
  if (reason === 'device_not_found' || reason === 'no_devices') return 'disconnected';
  if (reason !== undefined && failure.details?.retriable !== true) throw failure;
  return failure;
}

function stoppedTargetSuccess(): TargetShutdownResult {
  return { success: true, exitCode: 0, stdout: '', stderr: '' };
}
