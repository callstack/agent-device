import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DeviceInventoryRequest } from './device-inventory.ts';
import type { RunnerCallOptions } from './interactor-types.ts';

/** Typed `details.reason` every platform reports when the boot deadline expires. */
export const BOOT_TIMEOUT_REASON = 'boot_timeout';

export type AndroidEmulatorLaunchIdentity = Readonly<{ pid: number; startTime: string }>;

/**
 * What a host's `terminate` proved about the emulator process it launched. `stopped` covers the
 * process that exited on its own and the one that had to be stopped by pid; `not_confirmed` means
 * the stop was not proved — the pid is unrecorded, the launch's start time was never read, or the
 * process survived every signal the host was allowed to send, which may already have signaled it —
 * so the launch must be assumed running and the host keeps its record.
 */
export type AndroidEmulatorTerminateConfirmation = 'stopped' | 'not_confirmed';

/**
 * What one failed boot hands the composed stop of its own launch: the process it launched, the
 * device the boot last named — its serial is where ownership is recorded — and the host's own
 * stop of that process, whose answer is the host's proof, never the guard's.
 */
export type AndroidEmulatorLaunchStopRequest = Readonly<{
  pid: number;
  device: DeviceInfo;
  stop: () => Promise<AndroidEmulatorTerminateConfirmation>;
}>;

/**
 * Why a composed launch stop kept the launch running instead of signalling it. The first two
 * values name the same concepts the failed-open cleanup reasons (#4764) name; the last is the
 * answer no one gave.
 */
export const ANDROID_EMULATOR_LAUNCH_KEEP_REASONS = {
  deviceInUse: 'device-in-use',
  daemonPolicyDenied: 'daemon-policy-denied',
  ownershipUnanswered: 'ownership-unanswered',
} as const;

/**
 * What the composed stop of one launch decided. `stopped` means the host proved the launch's
 * process stopped; `not_confirmed` means the host did not prove the stop — refused, unrecorded,
 * unproven identity, or a process that survived the signals it was sent — so the launch must be
 * assumed running; `kept_running` names why the stop never ran.
 */
export type AndroidEmulatorLaunchStopOutcome =
  | Readonly<{ outcome: 'stopped' }>
  | Readonly<{
      outcome: 'kept_running';
      reason: (typeof ANDROID_EMULATOR_LAUNCH_KEEP_REASONS)[keyof typeof ANDROID_EMULATOR_LAUNCH_KEEP_REASONS];
    }>
  | Readonly<{ outcome: 'not_confirmed' }>;

export type EnsureReadyInput = Readonly<{
  /** Only Apple ensureReady skips speculative runner warmup. Boot operations ignore this flag. */
  skipRunnerWarmup?: true;
  /**
   * Reports the emulator process THIS boot launched, once the host knows about it: the recorded
   * identity when the host could read the process's start time, and nothing when it could not. A boot
   * that found the device already running reports nothing at all, so a caller that hears this can
   * never mistake somebody else's running emulator for its own launch.
   */
  onAndroidEmulatorLaunch?: (identity: AndroidEmulatorLaunchIdentity | undefined) => void;
  /**
   * Stops the emulator process this boot launched, but only once no other session or device claim
   * owns it: the caller composes this per request, answers ownership and runs the bound host stop
   * under one hold of the device's claim lock, so a launch another client took between the launch
   * and the failure is never stopped (#4993). A boot that failed before discovery named a serial
   * is not asked here — ownership is recorded under the serial, so there is nothing to ask yet,
   * and readiness keeps that launch running rather than signal it (#5759).
   *
   * Only a caller that can read session and claim state — the daemon — composes one, and every
   * daemon route that can fail a boot composes it. A boot with no composed stop keeps its launch:
   * stopping requires the proof this operation gives, and a caller that cannot give it leaves the
   * process for its owner rather than risk stopping one.
   */
  stopUnownedAndroidEmulatorLaunch?: (
    stop: AndroidEmulatorLaunchStopRequest,
  ) => Promise<AndroidEmulatorLaunchStopOutcome>;
  serial?: string;
  androidSerialAllowlist?: readonly string[];
  /**
   * Absolute deadline (epoch ms), from `boot --timeout`, already validated finite and positive.
   * Bounds a cold boot wait; the Apple and Android runtimes honor it. HarmonyOS, Vega, and Linux
   * have no boot wait to bound.
   */
  deadlineAtMs?: number;
}>;

export type DeviceReadinessRuntimeOperations = Readonly<{
  ensureReady(input: EnsureReadyInput): Promise<DeviceInfo>;
  bootTarget(input: EnsureReadyInput): Promise<DeviceInfo>;
  bootTargetHeadless(input: EnsureReadyInput): Promise<DeviceInfo>;
}>;

export type DeviceReadinessRuntimeHost = Readonly<{
  applePhysical: Readonly<{
    ensureConnected(device: DeviceInfo, signal: AbortSignal): Promise<void>;
  }>;
  appleAutomation: Readonly<{
    /** The runner build writes to the log that `runner` names. */
    keepHot(device: DeviceInfo, runner?: RunnerCallOptions): void;
    /** Reads the bounded memo populated only by a fresh native Booted observation. */
    wasRecentlyObservedBooted(device: DeviceInfo): Promise<boolean>;
    /**
     * Publishes a FRESH Booted observation. `simctl list devices -j` costs ~0.7s per spawn and one
     * flow makes several boot checks, so the host memoizes what readiness just observed. Callers
     * must never publish a cached or persisted listing.
     */
    markBooted(device: DeviceInfo): void;
  }>;
  androidEmulator: Readonly<{
    discover(request: DeviceInventoryRequest, signal: AbortSignal): Promise<readonly DeviceInfo[]>;
    launch(avdName: string, headless: boolean, bootBudgetMs: number): Promise<number>;
    /**
     * What this host's `launch` of `pid` recorded about the emulator process it started, or nothing
     * when that launch is unknown here or its start time could not be read. The caller records it
     * beside the serial the launch came up on, so a later stop can prove the running emulator is
     * still that process.
     */
    bindLaunchedEmulator?(
      pid: number,
      device: DeviceInfo,
    ): Promise<AndroidEmulatorLaunchIdentity | undefined>;
    /**
     * Stops the emulator process this host's `launch` of `pid` started, signaling it only while
     * the recorded start time and the launched AVD both still name it, and answers what it proved
     * stopped. Throws without signaling when the daemon's policy denies `device-shutdown`; a
     * caller that must not lose its own failure catches that refusal: the launch stays running.
     */
    terminate(pid: number): Promise<AndroidEmulatorTerminateConfirmation>;
  }>;
}>;
