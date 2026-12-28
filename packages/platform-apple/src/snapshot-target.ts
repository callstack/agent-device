import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { ReadinessPhase } from '@agent-device/contracts/wait';
import { createDetachedAttempts, waitForDetachedAttempt } from './detached-attempt.ts';
import {
  readSimctlDevicesByRuntime,
  simulatorAddressFor,
  type SimulatorAddress,
} from './core/simctl.ts';
import { runSimctlForDevice } from './core/simctl-execution.ts';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { readSnapshotTargetProcessStartTime } from './snapshot-process.ts';

/** Identity re-check of a cached target: one local `ps`, never CoreSimulator IPC. */
const TARGET_IDENTITY_TIMEOUT_MS = 3_000;
/**
 * How long one capture waits for an in-flight discovery before taking the XCTest fallback.
 * Discovery spawns `simctl launchctl list` through xcrun: ~1s on an idle Mac, several seconds
 * on a loaded CI host. The wait is per capture, so captures that keep arriving while the probe
 * runs each spend up to this long; the probe itself is shared and outlives them.
 */
const TARGET_DISCOVERY_WAIT_MS = 1_500;
/** Overall deadline of one discovery (both simctl probes and the `ps` identity read). */
const TARGET_DISCOVERY_TIMEOUT_MS = 15_000;
const SIMULATOR_TARGET_REASONS = {
  // The wait ran out while the discovery of the app's simulator process was still running.
  discoveryPending: { reason: 'simulator-target-discovery-pending' },
  // The app has no running process on the simulator.
  notRunning: { reason: 'simulator-target-unavailable' },
  // The simulator could not be asked for its running apps.
  probeFailed: { reason: 'simulator-target-probe-failed' },
  // The app's simulator process was found, but its identity could not be read.
  identityUnavailable: { reason: 'simulator-target-identity-unavailable' },
  // The simulator could not be asked for its runtime.
  runtimeProbeFailed: { reason: 'simulator-runtime-probe-failed' },
  // The simulator reported no runtime.
  runtimeUnavailable: { reason: 'simulator-runtime-unavailable' },
} as const satisfies ReasonTable<'snapshot capture'>;

type SimulatorTargetReason =
  (typeof SIMULATOR_TARGET_REASONS)[keyof typeof SIMULATOR_TARGET_REASONS]['reason'];

export type SimulatorSnapshotTarget = Readonly<{
  simulator: SimulatorAddress;
  runtime: string;
  pid: number;
  generation: string;
  targetId: string;
  processStartTime: string;
}>;

type ResolveSimulatorSnapshotTarget = (
  device: DeviceInfo,
  appBundleId: string,
  signal: AbortSignal,
) => Promise<SimulatorSnapshotTarget>;

export type SimulatorSnapshotTargetResolver = Readonly<{
  /** The cached target when its process start time still matches, otherwise a fresh discovery. */
  resolveTarget: ResolveSimulatorSnapshotTarget;
  /** Drops the cached target and joins or starts a discovery. */
  refreshTarget: ResolveSimulatorSnapshotTarget;
  /**
   * The simulator's runtime identifier, which picks the bridge binary; cached per device. `signal`
   * ends only this caller's wait: the shared probe keeps running for the others.
   */
  readRuntime(device: DeviceInfo, signal: AbortSignal): Promise<string>;
}>;

export function createSimulatorSnapshotTargetResolver(
  matchesProcess?: (
    target: SimulatorSnapshotTarget,
    signal: AbortSignal,
  ) => Promise<boolean | undefined>,
  servesSpringBoard?: (device: DeviceInfo) => boolean,
): SimulatorSnapshotTargetResolver {
  const targets = new Map<string, SimulatorSnapshotTarget>();
  const runtimeByDevice = new Map<string, Promise<string>>();
  // One discovery per target at a time, detached from the caller's signal: a capture that gives up
  // on it, or is cancelled, must not take it down. A discovery that fails is forgotten, so the next
  // capture starts a new one.
  const discoveries = createDetachedAttempts<SimulatorSnapshotTarget>({
    waitMs: TARGET_DISCOVERY_WAIT_MS,
  });
  const refreshTarget: ResolveSimulatorSnapshotTarget = async (device, appBundleId, signal) => {
    signal.throwIfAborted();
    const key = `${device.id}:${appBundleId}`;
    targets.delete(key);
    return await discoveries.value(key, {
      start: async () => {
        const target = await resolveSimulatorSnapshotTarget(
          device,
          appBundleId,
          runtimeByDevice,
          appBundleId === 'com.apple.springboard' && servesSpringBoard?.(device)
            ? 'com.apple.SpringBoard'
            : undefined,
        );
        targets.set(key, target);
        return target;
      },
      wait: (waitMs, stop) =>
        waitForDetachedAttempt({
          waitMs,
          signal,
          stop,
          cancelled: () => discoveryCancelled(signal),
        }),
      pending: () =>
        targetError(SIMULATOR_TARGET_REASONS.discoveryPending.reason, device, appBundleId),
    });
  };
  const resolveTarget: ResolveSimulatorSnapshotTarget = async (device, appBundleId, signal) => {
    signal.throwIfAborted();
    const cached = targets.get(`${device.id}:${appBundleId}`);
    if (cached) {
      // Only a guest start time previously tied to this generation by the host can replace ps.
      const current = await matchesProcess?.(cached, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (current === true) return cached;
      if (current === false) return refreshTarget(device, appBundleId, signal);
      const observed = await readSnapshotTargetProcessStartTime(cached.pid, {
        signal,
        timeoutMs: TARGET_IDENTITY_TIMEOUT_MS,
      });
      signal.throwIfAborted();
      if (observed === cached.processStartTime) return cached;
    }
    return await refreshTarget(device, appBundleId, signal);
  };
  return Object.freeze({
    resolveTarget,
    refreshTarget,
    readRuntime: async (device: DeviceInfo, signal: AbortSignal) => {
      signal.throwIfAborted();
      return await awaitWithSignal(
        readSimulatorRuntime(device, runtimeByDevice, Date.now() + TARGET_DISCOVERY_TIMEOUT_MS),
        signal,
      );
    },
  });
}

/** A caller cancelled while it waited on a running discovery: its time went to readiness work. */
function discoveryCancelled(signal: AbortSignal): AppError {
  return createRequestCanceledError(
    { readinessPhase: 'target-discovery' satisfies ReadinessPhase },
    signal.reason,
  );
}

/**
 * Whether a resolver failure only says the discovery is still running. The discovery keeps going
 * under its own deadline, so asking again joins it rather than starting another.
 */
export function isSimulatorTargetDiscoveryPending(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === SIMULATOR_TARGET_REASONS.discoveryPending.reason
  );
}

/** Whether a resolver failure says the app has no running process, not that discovery failed. */
export function isSimulatorTargetNotRunning(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === SIMULATOR_TARGET_REASONS.notRunning.reason
  );
}

async function resolveSimulatorSnapshotTarget(
  device: DeviceInfo,
  appBundleId: string,
  runtimeByDevice: Map<string, Promise<string>>,
  systemJob?: string,
): Promise<SimulatorSnapshotTarget> {
  const deadline = Date.now() + TARGET_DISCOVERY_TIMEOUT_MS;
  // Both probes settle before this discovery does: a discovery that gave up on the first
  // failure would release its single-flight slot while the other probe still runs, and every
  // capture after it would start a probe of its own.
  const [jobsProbe, runtimeProbe] = await Promise.allSettled([
    runSimctlForDevice(device, ['spawn', device.id, 'launchctl', 'list'], {
      allowFailure: true,
      timeoutMs: remainingMs(deadline),
    }),
    readSimulatorRuntime(device, runtimeByDevice, deadline),
  ]);
  if (jobsProbe.status === 'rejected') throw jobsProbe.reason;
  if (runtimeProbe.status === 'rejected') throw runtimeProbe.reason;
  const jobs = jobsProbe.value;
  const runtime = runtimeProbe.value;
  if (jobs.exitCode !== 0) {
    throw targetError(SIMULATOR_TARGET_REASONS.probeFailed.reason, device, appBundleId);
  }
  const job = readApplicationJob(jobs.stdout, appBundleId, systemJob);
  if (!job) {
    throw targetError(SIMULATOR_TARGET_REASONS.notRunning.reason, device, appBundleId);
  }
  const processStartTime = await readSnapshotTargetProcessStartTime(job.pid, {
    timeoutMs: Math.min(TARGET_IDENTITY_TIMEOUT_MS, remainingMs(deadline)),
  });
  if (!processStartTime) {
    throw targetError(SIMULATOR_TARGET_REASONS.identityUnavailable.reason, device, appBundleId);
  }
  return Object.freeze({
    simulator: simulatorAddressFor(device),
    runtime,
    pid: job.pid,
    generation: `${job.pid}:${job.label}:${processStartTime}`,
    targetId: `${device.id}:${appBundleId}`,
    processStartTime,
  });
}

async function readSimulatorRuntime(
  device: DeviceInfo,
  runtimeByDevice: Map<string, Promise<string>>,
  deadline: number,
): Promise<string> {
  const existing = runtimeByDevice.get(device.id);
  if (existing) return await existing;
  const pending = runSimctlForDevice(device, ['list', 'devices', '-j'], {
    allowFailure: true,
    timeoutMs: remainingMs(deadline),
  }).then((result) => {
    if (result.exitCode !== 0)
      throw targetError(SIMULATOR_TARGET_REASONS.runtimeProbeFailed.reason, device, '');
    const runtime = Object.entries(readSimctlDevicesByRuntime(result.stdout)).find(([, devices]) =>
      devices.some((candidate) => candidate.udid === device.id),
    )?.[0];
    if (!runtime) throw targetError(SIMULATOR_TARGET_REASONS.runtimeUnavailable.reason, device, '');
    return runtime;
  });
  runtimeByDevice.set(device.id, pending);
  try {
    return await pending;
  } catch (error) {
    runtimeByDevice.delete(device.id);
    throw error;
  }
}

function readApplicationJob(
  output: string,
  appBundleId: string,
  systemJob?: string,
): { pid: number; label: string } | undefined {
  for (const line of output.split('\n')) {
    const [pidText, , label] = line.trim().split(/\s+/);
    if (!pidText || !label) continue;
    if (systemJob ? label !== systemJob : !label.startsWith(`UIKitApplication:${appBundleId}[`))
      continue;
    const pid = Number(pidText);
    if (Number.isSafeInteger(pid) && pid > 0) return { pid, label };
  }
  return undefined;
}

function remainingMs(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

function targetError(
  reason: SimulatorTargetReason,
  device: DeviceInfo,
  appBundleId: string,
): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `Unable to resolve the running iOS Simulator app (${reason}).`,
    {
      reason,
      deviceId: device.id,
      appBundleId,
    },
  );
}
