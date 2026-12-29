import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { execFailureDetails, requireExecSuccess } from '@agent-device/host-kit/command';
import { Deadline, retryWithPolicy } from '@agent-device/host-kit/retry';

import { createTtlMemo } from '@agent-device/kernel/ttl-memo';
import {
  BOOT_FAILURE_REASONS,
  bootFailureHint,
  classifyBootFailure,
} from '@agent-device/provision-kit/boot-diagnostics';

import {
  IOS_BOOT_TIMEOUT_MS,
  IOS_SIMCTL_LIST_TIMEOUT_MS,
  IOS_SIMULATOR_SHOW_TIMEOUT_MS,
} from './config.ts';
import {
  buildSimctlArgsForDevice,
  isSimctlStateOff,
  readSimctlDeviceState,
  simctlBootRefusedAlreadyBooted,
} from './simctl.ts';
import { runAppleToolCommand, runXcrun } from './tool-provider.ts';

type SimulatorCommandOptions = {
  signal?: AbortSignal;
};

// Recently-observed-Booted memo. `simctl list devices -j` costs ~0.7s per
// spawn, and a single open --relaunch used to pay it three times (resolve,
// close, launch). Mirrors the DEVICE_READY_CACHE_TTL_MS tradeoff at the daemon
// layer: a simulator shut down externally inside the window surfaces the raw
// simctl error instead of an auto-boot. Transitions we own update the memo.
// Exported so unit tests can assert TTL behavior without duplicating the value.
export const SIMULATOR_BOOTED_MEMO_TTL_MS = 5_000;
const simulatorBootedMemo = createTtlMemo<string, true>({ ttlMs: SIMULATOR_BOOTED_MEMO_TTL_MS });

function simulatorBootedMemoKey(device: DeviceInfo): string {
  return `${device.id}|${device.simulatorSetPath ?? ''}`;
}

// A boot stays its own request's proof after the memo expired, because on a busy host the launch can
// come much later. The stored check answers whether that request is asking; any other one looks again.
const simulatorBootProofs = new Map<string, () => boolean>();

export function wasSimulatorRecentlyObservedBooted(device: DeviceInfo): boolean {
  const key = simulatorBootedMemoKey(device);
  return simulatorBootedMemo.get(key) === true || simulatorBootProofs.get(key)?.() === true;
}

// Also called by the device-inventory parser: a `simctl list` that reports a
// simulator Booted is the same observation ensureBootedSimulator would make,
// so resolving a device seeds the memo and the boot checks that follow in the
// same request cost nothing. Callers must only pass FRESH observations —
// seeding from a cached or persisted device listing would poison the memo.
export function markSimulatorBooted(device: DeviceInfo, holdsProof?: () => boolean): void {
  const key = simulatorBootedMemoKey(device);
  simulatorBootedMemo.set(key, true);
  if (holdsProof) simulatorBootProofs.set(key, holdsProof);
}

export function requireSimulatorDevice(device: DeviceInfo, command: string): void {
  if (device.kind !== 'simulator') {
    throw new AppError('UNSUPPORTED_OPERATION', `${command} is only supported on iOS simulators`);
  }
}

export async function openIosSimulatorApp(options: SimulatorCommandOptions = {}): Promise<void> {
  await runAppleToolCommand('open', ['-g', '-a', 'Simulator'], {
    allowFailure: true,
    signal: options.signal,
    timeoutMs: IOS_SIMULATOR_SHOW_TIMEOUT_MS,
  });
}

export async function ensureBootedSimulator(
  device: DeviceInfo,
  options: SimulatorCommandOptions = {},
): Promise<void> {
  if (device.kind !== 'simulator') return;
  options.signal?.throwIfAborted();
  if (wasSimulatorRecentlyObservedBooted(device)) return;
  const state = await getSimulatorState(device, options.signal);
  if (state === 'Booted') {
    markSimulatorBooted(device);
    return;
  }

  const deadline = Deadline.fromTimeoutMs(IOS_BOOT_TIMEOUT_MS);
  let bootResult:
    | {
        stdout: string;
        stderr: string;
        exitCode: number;
      }
    | undefined;
  let bootStatusResult:
    | {
        stdout: string;
        stderr: string;
        exitCode: number;
      }
    | undefined;

  // The retry policy, the deadline classifier, and the final rethrow classify the same failure
  // against the same captured output. Either capture may still be absent when a classifier runs
  // — an early boot failure has no bootstatus — so the fallback order reads them live here.
  const classifyAttempt = (error: unknown) =>
    classifyBootFailure({
      error,
      stdout: bootStatusResult?.stdout ?? bootResult?.stdout,
      stderr: bootStatusResult?.stderr ?? bootResult?.stderr,
      context: { platform: 'ios', phase: 'boot' },
    });

  try {
    await retryWithPolicy(
      async ({ deadline: attemptDeadline }) => {
        if (attemptDeadline?.isExpired()) {
          throw new AppError('COMMAND_FAILED', 'iOS simulator boot deadline exceeded', {
            timeoutMs: IOS_BOOT_TIMEOUT_MS,
          });
        }

        const remainingMs = Math.max(1_000, attemptDeadline?.remainingMs() ?? IOS_BOOT_TIMEOUT_MS);
        const boot = await runXcrun(buildSimctlArgsForDevice(device, ['boot', device.id]), {
          allowFailure: true,
          signal: options.signal,
          timeoutMs: remainingMs,
        });
        bootResult = boot;

        const bootAlreadyDone = simctlBootRefusedAlreadyBooted(
          `${bootResult.stdout}\n${bootResult.stderr}`,
        );

        if (bootResult.exitCode !== 0 && !bootAlreadyDone) {
          throw new AppError(
            'COMMAND_FAILED',
            'simctl boot failed',
            execFailureDetails(bootResult),
          );
        }

        const bootStatus = await runXcrun(
          buildSimctlArgsForDevice(device, ['bootstatus', device.id, '-b']),
          {
            allowFailure: true,
            signal: options.signal,
            timeoutMs: remainingMs,
          },
        );
        bootStatusResult = bootStatus;

        requireExecSuccess(bootStatusResult, 'simctl bootstatus failed');

        const nextState = await getSimulatorState(device, options.signal);
        if (nextState !== 'Booted') {
          throw new AppError('COMMAND_FAILED', 'Simulator is still booting', { state: nextState });
        }
      },
      {
        maxAttempts: 3,
        baseDelayMs: 500,
        maxDelayMs: 2000,
        jitter: 0.2,
        shouldRetry: (error) => {
          const reason = classifyAttempt(error);
          return (
            reason !== BOOT_FAILURE_REASONS.iosBootTimeout.reason &&
            reason !== BOOT_FAILURE_REASONS.ciResourceStarvationSuspected.reason
          );
        },
      },
      {
        deadline,
        phase: 'boot',
        signal: options.signal,
        classifyReason: classifyAttempt,
      },
    );
  } catch (error) {
    const reason = classifyAttempt(error);

    throw new AppError('COMMAND_FAILED', 'iOS simulator failed to boot', {
      platform: 'ios',
      deviceId: device.id,
      timeoutMs: IOS_BOOT_TIMEOUT_MS,
      elapsedMs: deadline.elapsedMs(),
      reason,
      hint: bootFailureHint(reason),
      boot: bootResult,
      bootstatus: bootStatusResult,
    });
  }

  markSimulatorBooted(device);
  await openIosSimulatorApp({ signal: options.signal });
}

/**
 * Reads fresh simctl state within the caller's budget.
 * Unknown state returns null; process timeouts and cancellation throw.
 * A simulator that is off drops the booted memo, so the next boot check cannot skip the boot.
 */
export async function readSimulatorBootState(
  device: DeviceInfo,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<string | null> {
  const simctlArgs = buildSimctlArgsForDevice(device, ['list', 'devices', '-j']);
  const result = await runXcrun(simctlArgs, {
    allowFailure: true,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
  if (result.exitCode !== 0) return null;
  const state = readSimctlDeviceState(result.stdout, device.id);
  if (isSimctlStateOff(state)) {
    simulatorBootedMemo.delete(simulatorBootedMemoKey(device));
    simulatorBootProofs.delete(simulatorBootedMemoKey(device));
  }
  return state;
}

async function getSimulatorState(device: DeviceInfo, signal?: AbortSignal): Promise<string | null> {
  return await readSimulatorBootState(device, { signal, timeoutMs: IOS_SIMCTL_LIST_TIMEOUT_MS });
}
