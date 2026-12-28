import os from 'node:os';
import { BOOT_TIMEOUT_REASON } from '@agent-device/contracts/device-readiness-runtime';
import type { DeviceBootPerformance } from '@agent-device/contracts/device-boot';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { isMacOs, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { requireExecSuccess } from '@agent-device/host-kit/command';
import { emitRequestProgress } from '@agent-device/host-kit/request';
import { simctlBootRefusedAlreadyBooted, scopeSimctlArgsForDevice } from '../core/simctl.ts';
import { getSimulatorState } from '../simulator-state.ts';

/** Readiness reads exactly these host ports; the lifecycle binding composes the same subset. */
export type AppleReadinessHost = Pick<
  PlatformRuntimeHost,
  'appleTools' | 'commands' | 'deviceReadiness'
>;

const BOOT_TIMEOUT_MS = 120_000;
const LIST_TIMEOUT_MS = 15_000;
const COLD_OPEN_LIST_TIMEOUT_MS = 60_000;
const FEW_CORES = 4;

export type AppleReadinessOptions = Readonly<{
  skipRunnerWarmup?: true;
  /**
   * Absolute deadline for the Simulator boot wait. A first boot runs Apple's data migration and
   * can take minutes, so a caller-stated `--timeout` must reach this wait instead of the
   * 120-second default preempting it (#2324). Without a deadline the default applies.
   */
  deadlineAtMs?: number;
  /** Set by `open` on an iPhone simulator, maybe the first on a fresh, still busy host. */
  coldOpen?: boolean;
  /**
   * Runs when this call is about to cold-boot the simulator. `open` uses it to start warming the
   * runner cache in parallel with the boot, which is the whole reason the hook exists.
   */
  onColdBootStart?: () => void;
  /**
   * Reports what this call's own boot step did with its boot: `performed: true` when it started the
   * boot, `already-booted` when the Simulator was up before the call — a fresh Booted listing, a
   * recent boot observation, or `simctl` refusing the boot — and `no-boot-attempt` for a target this
   * call readies without a simulator boot: macOS, a physical device, or another kind. #4791: this is
   * the positive proof `open` needs to own the boot, and it is the only report a boot attempt makes —
   * an option the caller leaves unset costs it nothing.
   */
  onSimulatorBoot?: (performance: DeviceBootPerformance) => void;
}>;

export async function ensureAppleReady(
  host: AppleReadinessHost,
  device: DeviceInfo,
  signal: AbortSignal,
  options: AppleReadinessOptions = {},
): Promise<DeviceInfo> {
  signal.throwIfAborted();
  // #4791: every exit of this function states what its boot step did with this call, so a caller
  // that needs to know whether it caused the boot never has to read a device snapshot instead.
  const reportBoot = (performance: DeviceBootPerformance) => options.onSimulatorBoot?.(performance);
  if (isMacOs(device)) {
    reportBoot({ performed: false, reason: 'no-boot-attempt' });
    return { ...device, booted: true };
  }
  if (device.kind === 'device') {
    await host.deviceReadiness.applePhysical.ensureConnected(device, signal);
    reportBoot({ performed: false, reason: 'no-boot-attempt' });
    return { ...device, booted: true };
  }
  if (device.kind !== 'simulator') {
    reportBoot({ performed: false, reason: 'no-boot-attempt' });
    return { ...device, booted: true };
  }

  const keepHot = () => {
    if (!options.skipRunnerWarmup) host.deviceReadiness.appleAutomation.keepHot(device);
  };
  const recentlyObservedBooted = await readRecentBootObservation(host, device);
  if (recentlyObservedBooted) {
    keepHot();
    reportBoot({ performed: false, reason: 'already-booted' });
    return { ...device, booted: true };
  }
  const state = await simulatorState(host, device, signal, options);
  let bootPerformed: DeviceBootPerformance | undefined;
  if (state !== 'Booted') {
    // On few cores a build beside the boot slows both and every step after them, so it waits.
    const buildBesideBoot = !options.coldOpen || os.availableParallelism() > FEW_CORES;
    if (buildBesideBoot) (options.onColdBootStart ?? keepHot)();
    const startedBoot = await bootSimulator(host, device, signal, options);
    bootPerformed = startedBoot
      ? { performed: true }
      : { performed: false, reason: 'already-booted' };
  }
  keepHot();
  // Publish the fresh observation so the boot checks later in this flow skip their own listing.
  host.deviceReadiness.appleAutomation.markBooted(device);
  reportBoot(bootPerformed ?? { performed: false, reason: 'already-booted' });
  return { ...device, booted: true };
}

async function readRecentBootObservation(
  host: AppleReadinessHost,
  device: DeviceInfo,
): Promise<boolean> {
  try {
    return await host.deviceReadiness.appleAutomation.wasRecentlyObservedBooted(device);
  } catch {
    return false;
  }
}

/** True when the `simctl boot` this call issued started the boot, false when it was refused as already booted. */
async function bootSimulator(
  host: AppleReadinessHost,
  device: DeviceInfo,
  signal: AbortSignal,
  options: AppleReadinessOptions,
): Promise<boolean> {
  const deadlineAtMs = options.deadlineAtMs ?? Date.now() + BOOT_TIMEOUT_MS;
  let started = false;
  let bootComplete = false;
  try {
    started = await startSimulatorBoot(host, device, signal, deadlineAtMs);
    await waitForSimulatorBoot(host, device, signal, deadlineAtMs);
    bootComplete = true;
    await showSimulator(host, signal).catch((error: unknown) => {
      if (!options.coldOpen) throw error;
    });
    signal.throwIfAborted();
  } catch (error) {
    if (started && !bootComplete && signal.aborted) await shutdownSimulator(host, device);
    signal.throwIfAborted();
    // The wait ended past its deadline: report the budget, not whichever tool call it cut short.
    // The Simulator keeps booting so the next attempt finds it further along or ready.
    if (!bootComplete && Date.now() >= deadlineAtMs) throw bootDeadlineError(device, error);
    throw error;
  }
  return started;
}

/** Issues `simctl boot`; true when this call started the boot, false when it was already booted. */
async function startSimulatorBoot(
  host: AppleReadinessHost,
  device: DeviceInfo,
  signal: AbortSignal,
  deadlineAtMs: number,
): Promise<boolean> {
  const boot = await host.appleTools.run(
    {
      tool: 'simctl',
      args: scopeSimctlArgsForDevice(device, ['boot', device.id]),
      allowFailure: true,
      timeoutMs: remainingBootBudgetMs(deadlineAtMs, device),
    },
    signal,
  );
  const alreadyBooted = simctlBootRefusedAlreadyBooted(`${boot.stdout}\n${boot.stderr}`);
  if (!alreadyBooted) requireExecSuccess(boot, 'simctl boot failed');
  return !alreadyBooted;
}

async function waitForSimulatorBoot(
  host: AppleReadinessHost,
  device: DeviceInfo,
  signal: AbortSignal,
  deadlineAtMs: number,
): Promise<void> {
  emitRequestProgress({
    type: 'command',
    status: 'progress',
    message: 'Waiting for the Simulator to finish booting...',
    coldStart: device.appleOs === 'ios',
  });
  const status = await host.appleTools.run(
    {
      tool: 'simctl',
      args: scopeSimctlArgsForDevice(device, ['bootstatus', device.id, '-b']),
      allowFailure: true,
      timeoutMs: remainingBootBudgetMs(deadlineAtMs, device),
    },
    signal,
  );
  requireExecSuccess(status, 'simctl bootstatus failed');
  signal.throwIfAborted();
  if (Date.now() >= deadlineAtMs) throw bootDeadlineError(device);
}

function remainingBootBudgetMs(deadlineAtMs: number, device: DeviceInfo): number {
  const remainingMs = deadlineAtMs - Date.now();
  if (remainingMs <= 0) throw bootDeadlineError(device);
  return remainingMs;
}

function bootDeadlineError(device: DeviceInfo, cause?: unknown): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'Simulator did not finish booting within the startup budget',
    {
      reason: BOOT_TIMEOUT_REASON,
      deviceId: device.id,
      hint: 'The Simulator keeps booting in the background; a first boot can take several minutes. Retry once it is up, or pass a larger --timeout.',
    },
    cause instanceof Error ? cause : undefined,
  );
}

async function simulatorState(
  host: AppleReadinessHost,
  device: DeviceInfo,
  signal: AbortSignal,
  { coldOpen, deadlineAtMs }: AppleReadinessOptions,
): Promise<string | null> {
  const timeoutMs =
    coldOpen && deadlineAtMs !== undefined
      ? Math.min(COLD_OPEN_LIST_TIMEOUT_MS, remainingBootBudgetMs(deadlineAtMs, device))
      : LIST_TIMEOUT_MS;
  return await getSimulatorState(host.appleTools, device, signal, timeoutMs);
}

async function showSimulator(host: AppleReadinessHost, signal: AbortSignal): Promise<void> {
  await host.commands.run(
    { executable: 'open', args: ['-g', '-a', 'Simulator'], allowFailure: true, timeoutMs: 10_000 },
    signal,
  );
}

async function shutdownSimulator(host: AppleReadinessHost, device: DeviceInfo): Promise<void> {
  await host.appleTools
    .run({
      tool: 'simctl',
      args: scopeSimctlArgsForDevice(device, ['shutdown', device.id]),
      timeoutMs: 10_000,
      allowFailure: true,
    })
    .catch(() => {});
}
