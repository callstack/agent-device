/**
 * @agent-device/apple-runner - the Apple XCUITest runner client.
 *
 * The package entry names its whole surface. Host-bound operations evaluate the implementation, so
 * they reach their host capabilities through the `AppleRunnerHost` port, which `platform-apple`
 * binds once through `bindAppleRunnerHost` before any operation runs. `runApplePressSeries`,
 * `createLaunchedAppleRunnerProvider`, and the legacy device-set restore stay behind
 * function-scoped imports so the entry evaluates only what a host-bound operation needs.
 */

export { RUNNER_STARTUP_TIMEOUT_MS } from './runner-startup-transport.ts';
export { listUsbmuxDeviceUdids } from './runner-usbmux.ts';
export async function createLaunchedAppleRunnerProvider(
  ...args: Parameters<
    typeof import('./runner-launcher-provider.ts').createLaunchedAppleRunnerProvider
  >
) {
  const { createLaunchedAppleRunnerProvider } = await import('./runner-launcher-provider.ts');
  return createLaunchedAppleRunnerProvider(...args);
}

export {
  bindAppleRunnerHost,
  type AppleRunnerHost,
  type RunnerDeviceClaimAuthorityProbe,
} from './host.ts';
export type {
  IosDeveloperDiskImageState,
  IosDeveloperModeState,
  IosDeviceReadiness,
  IosDeviceReadinessRemedies,
  IosPhysicalDeviceBackend,
  IosPhysicalDeviceRunnerControl,
} from './runner-physical-device.ts';
export {
  mintRunnerToken,
  RUNNER_ERROR_CODES,
  RUNNER_PASS_THROUGH_CODES,
  RUNNER_READY_PREFLIGHT_TIMEOUT_MS,
  SCROLL_KEYBOARD_OCCLUDES_SURFACE_RUNNER_CODE,
  buildRunnerSequenceCommand,
  parseRunnerSequenceResult,
  resolveRunnerRequestSignal,
  type RunnerCommand,
  type RunnerSnapshotBridgeRequest,
} from './runner-contract.ts';
export { runnerCommandSurfacePolicy } from './runner-command-traits.ts';
export { isRunnerMainThreadTimeoutError } from './runner-error-classification.ts';
export { isRunnerNativeAuditUnavailableError, RUNNER_ERROR_REASONS } from './runner-contract.ts';
export { resolveSelectedDeveloperDir } from './runner-toolchain-identity.ts';
export {
  hasScopedAppleRunnerProvider,
  withAppleRunnerProvider,
  type AppleRunnerCommandExecutor,
  type AppleRunnerCommandOptions,
  type AppleRunnerProvider,
} from './runner-provider.ts';
export {
  requireRunnerBuildSettingsMatchBuildLog,
  resolveExpectedRunnerCacheMetadata,
  resolveRunnerArchBuildSettings,
  resolveRunnerBundleBuildSettings,
  resolveRunnerContainerBundleIds,
  resolveRunnerPerformanceBuildSettings,
  resolveRunnerSandboxBuildArgs,
  resolveRunnerSigningBuildSettings,
} from './runner-cache-metadata.ts';
export {
  SHARED_SNAPSHOT_BRIDGE_READER_FILENAMES,
  RUNNER_SHARED_SOURCES,
  resolveRunnerDerivedOverride,
} from './apple-runner-platform.ts';
export {
  assertSafeDerivedCleanup,
  requireCertifiedRunnerCacheArtifacts,
  shouldDeleteRunnerDerivedRootEntry,
  writeRunnerCacheMetadataForArtifacts,
} from './runner-cache.ts';
export { buildAppleRunnerCacheWithoutDevice } from './runner-artifact.ts';
export {
  findXctestrun as findRunnerXctestrun,
  resolveExistingXctestrunProductPaths as resolveExistingRunnerProductPaths,
} from './runner-xctestrun-products.ts';
export { hasCachedAppleRunnerArtifact, resolveRunnerAppBundleId } from './runner-xctestrun.ts';
export { applyXctestRunnerAppIconFromDerivedPath } from './runner-icon.ts';
export { runnerLeaseCleanupAdapter } from './runner-disposal.ts';
export {
  cleanupRunnerLeasesForOwner,
  readStaleRunnerLease,
  verifyLeaseRunnerPidIdentity,
} from './runner-lease.ts';
export {
  detachIosRunnerSessionsForShutdown,
  readRunnerSessionLiveness,
  releaseIosRunnerOnClose,
  stopAllIosRunnerSessions,
  stopIosRunnerSession,
} from './runner-session.ts';

import type * as LegacyXctestDeviceSet from './legacy-xctest-device-set.ts';
import type * as RunnerSequence from './runner-sequence.ts';
import {
  Deadline,
  retryWithPolicy,
  emitDiagnostic,
  getRequestReadOnlyDeadlineMs,
  hasScopedAppleToolProvider,
} from './host.ts';
import { AppError } from '@agent-device/kernel/errors';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import { isCoreDeviceRunnerTarget } from './apple-runner-platform.ts';
import {
  ensureRunnerSession,
  readRunnerSessionLiveness,
  stopIosRunnerSession,
  validateRunnerDevice,
  releaseSpeculativeIosRunnerSession,
} from './runner-session.ts';
import {
  assertRunnerRequestActive,
  callerDeadlineExpired,
  resolveRunnerRequestSignal,
  withRunnerCommandId,
  type RunnerCommand,
} from './runner-contract.ts';
import { isRetryableRunnerError, isRunnerBusyError } from './runner-error-classification.ts';
import { isReadOnlyRunnerCommand } from './runner-command-traits.ts';
import {
  createLocalAppleRunnerProvider,
  resolveAppleRunnerProvider,
  type AppleRunnerCommandOptions,
  type AppleRunnerPrewarmOptions,
  type AppleRunnerProvider,
} from './runner-provider.ts';
import { createRunnerPhaseBudget, ensureXctestrunArtifact } from './runner-xctestrun.ts';
import {
  executeRunnerCommand,
  prepareLocalIosRunner,
  type PrepareIosRunnerOptions,
  type PrepareIosRunnerResult,
} from './runner-lifecycle.ts';
import { readRunnerStartupFailure, runnerRecycleLedgerKey } from './runner-recycle-ledger.ts';

// --- Runner command execution ---

/**
 * Attempts a read-only command may spend on one error class; 1 means no resend. A `RUNNER_BUSY`
 * refusal is the runner refusing fast on purpose while it drains abandoned XCTest work (#1105), so
 * that budget has to outlast the drain. When the request itself is read-only, busy refusals are
 * resent until {@link RUNNER_BUSY_DEADLINE_RESERVE_MS} before its deadline, so the last refusal (with
 * its attempt count) is the answer instead of the deadline's. A read inside an action (the viewport
 * read before a swipe, the selector query before a press) keeps the fixed window instead, because
 * the action dispatched after it needs the rest of the budget. The fixed window is a heuristic: 200ms doubling to a
 * 1s cap, no jitter, is 5.4s of delay across eight attempts before round trips, and a drain that
 * outlives it still surfaces as `RUNNER_BUSY` (the runner's own `abandonedForSeconds=` marker in
 * runner.log is the evidence for tuning it). Transport failures keep the pre-existing three attempts
 * either way. The budget is positional: the error on each attempt decides whether the loop may send
 * again, so three busy refusals followed by a transport failure resend no further.
 */
const RUNNER_BUSY_RESEND_ATTEMPTS = 8;
const TRANSPORT_RESEND_ATTEMPTS = 3;
const READ_ONLY_RESEND_POLICY = {
  baseDelayMs: 200,
  maxDelayMs: 1_000,
  jitter: 0,
};
/**
 * The last busy resend is decided before the window closes and sent one capped delay later, so the
 * reserve holds that delay and the refusal's round trip, which the runner answers at once.
 */
const RUNNER_BUSY_DEADLINE_RESERVE_MS = 2 * READ_ONLY_RESEND_POLICY.maxDelayMs;

type ReadOnlyResendBudget = {
  maxAttempts: number;
  resends: (error: unknown, attempt: number) => boolean;
};

function resolveReadOnlyResendBudget(requestId: string | undefined): ReadOnlyResendBudget {
  const requestDeadlineMs = getRequestReadOnlyDeadlineMs(requestId);
  const resendsOther = (error: unknown, attempt: number) =>
    attempt < (isRetryableRunnerError(error) ? TRANSPORT_RESEND_ATTEMPTS : 1);
  if (requestDeadlineMs === undefined) {
    return {
      maxAttempts: RUNNER_BUSY_RESEND_ATTEMPTS,
      resends: (error, attempt) =>
        isRunnerBusyError(error)
          ? attempt < RUNNER_BUSY_RESEND_ATTEMPTS
          : resendsOther(error, attempt),
    };
  }
  const windowMs = Math.max(0, requestDeadlineMs - Date.now() - RUNNER_BUSY_DEADLINE_RESERVE_MS);
  const busyWindow = Deadline.fromTimeoutMs(windowMs);
  return {
    // Every delay is at least the base delay, so the window holds no more attempts than this.
    maxAttempts: Math.max(
      TRANSPORT_RESEND_ATTEMPTS,
      Math.ceil(windowMs / READ_ONLY_RESEND_POLICY.baseDelayMs) + 1,
    ),
    resends: (error, attempt) =>
      isRunnerBusyError(error) ? !busyWindow.isExpired() : resendsOther(error, attempt),
  };
}

const NON_SURFACE_RUNNER_COMMANDS: ReadonlySet<RunnerCommand['command']> = new Set([
  'activate',
  'terminate',
  'appState',
  'status',
  'uptime',
  'targetReset',
  'idleStop',
  'shutdown',
  'snapshotBridge',
  'pasteboardWrite',
]);

function withIosRunnerSurface(
  device: DeviceInfo,
  command: RunnerCommand,
  options: AppleRunnerCommandOptions,
): RunnerCommand {
  if (
    command.surface !== undefined ||
    !isIosFamily(device) ||
    options.surface !== 'springboard' ||
    NON_SURFACE_RUNNER_COMMANDS.has(command.command)
  ) {
    return command;
  }
  return { ...command, surface: 'springboard' };
}

export async function runAppleRunnerCommand(
  device: DeviceInfo,
  command: RunnerCommand,
  options: AppleRunnerCommandOptions = {},
): Promise<Record<string, unknown>> {
  validateRunnerDevice(device);
  assertRunnerRequestActive(options.requestId);
  const runnerCommand = withRunnerCommandId(withIosRunnerSurface(device, command, options));
  const provider = resolveAppleRunnerRuntime(device, options);
  if (!isReadOnlyRunnerCommand(runnerCommand)) {
    return provider.runCommand(device, runnerCommand, options);
  }
  const budget = resolveReadOnlyResendBudget(options.requestId);
  const recycleKey = runnerRecycleLedgerKey(options, runnerCommand);
  let lastBusyRefusal: AppError | undefined;
  let attempts = 0;
  try {
    return await retryWithPolicy(
      () => {
        assertRunnerRequestActive(options.requestId);
        attempts += 1;
        return provider.runCommand(device, runnerCommand, options);
      },
      {
        ...READ_ONLY_RESEND_POLICY,
        maxAttempts: budget.maxAttempts,
        shouldRetry: (error, attempt) => {
          if (readRunnerStartupFailure(recycleKey, device.id)?.error === error) return false;
          assertRunnerRequestActive(options.requestId);
          if (isRunnerBusyError(error) && error instanceof AppError) lastBusyRefusal = error;
          return budget.resends(error, attempt);
        },
      },
      // The busy window is seconds long, so an abort must wake the delay instead of sleeping it
      // out and sending one more attempt.
      { signal: resolveRunnerRequestSignal(options) },
    );
  } catch (error) {
    if (isRunnerBusyError(error) && error instanceof AppError) {
      throw withBusyResendAttempts(error, attempts);
    }
    // A caller's deadline (a `wait` poll bounding this capture) that lands mid-window still has an
    // answer: the runner refused, and that typed refusal is what the caller can act on. Only a
    // cancelled request reports as a bare cancellation.
    if (lastBusyRefusal && callerDeadlineExpired(options)) {
      throw withBusyResendAttempts(lastBusyRefusal, attempts);
    }
    throw error;
  }
}

/** The busy refusal the resend ran out on, stating how many times the read was sent. */
function withBusyResendAttempts(refusal: AppError, attempts: number): AppError {
  refusal.details = { ...refusal.details, attempts };
  return refusal;
}

/** How long reads on a CoreDevice iPhone or iPad may wait for XCTest to see the relaunched app. */
const RELAUNCHED_APP_STATE_TIMEOUT_MS = 2_000;

export async function notifyIosRunnerAppRelaunched(
  device: DeviceInfo,
  options: AppleRunnerCommandOptions = {},
): Promise<void> {
  if (!isIosFamily(device)) return;
  try {
    await runAppleRunnerCommand(
      device,
      {
        command: 'targetReset',
        ...(isCoreDeviceRunnerTarget(device) ? { timeoutMs: RELAUNCHED_APP_STATE_TIMEOUT_MS } : {}),
      },
      options,
    );
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_runner_target_reset_failed',
      data: { deviceId: device.id, error: error instanceof Error ? error.message : String(error) },
    });
    await stopIosRunnerSession(device.id);
  }
}

type PrewarmIosRunnerOptions = AppleRunnerPrewarmOptions & {
  propagateError?: boolean;
};

/** Speculative host build: a request whose Apple tooling a provider serves has none to warm. */
export function prewarmAppleRunnerCache(
  device: DeviceInfo,
  options: PrewarmIosRunnerOptions = {},
): Promise<void> | undefined {
  if (!isIosFamily(device)) {
    return undefined;
  }
  if (hasScopedAppleToolProvider()) {
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_runner_cache_prewarm_unavailable',
      data: { deviceId: device.id },
    });
    return undefined;
  }
  return runBestEffortIosRunnerPrewarm({
    device,
    options,
    failurePhase: 'ios_runner_cache_prewarm_failed',
    task: async (runnerOptions) => {
      // A cache prewarm owns the build phase it starts: one budget for the wait on another
      // build's lock and the `xcodebuild` the cache decision may call for.
      const { DEFAULT_RUNNER_START_BUDGET_MS } = await import('./runner-start-budget.ts');
      const { buildTimeoutMs = 2 * DEFAULT_RUNNER_START_BUDGET_MS, signal } = runnerOptions;
      await ensureXctestrunArtifact(device, {
        ...runnerOptions,
        budget: createRunnerPhaseBudget(buildTimeoutMs, signal),
      });
    },
  });
}

export function prewarmIosRunnerSession(
  device: DeviceInfo,
  options: PrewarmIosRunnerOptions = {},
): Promise<void> | undefined {
  if (!isIosFamily(device)) {
    return undefined;
  }
  const provider = resolveAppleRunnerRuntime(device, options);
  const prewarmRunner = provider.prewarm;
  if (!prewarmRunner) {
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_runner_session_prewarm_unavailable',
      data: { deviceId: device.id },
    });
    return undefined;
  }
  return runBestEffortIosRunnerPrewarm({
    device,
    options,
    failurePhase: 'ios_runner_session_prewarm_failed',
    task: async (taskOptions) => {
      await prewarmRunner(device, taskOptions);
    },
  });
}

function runBestEffortIosRunnerPrewarm(params: {
  device: DeviceInfo;
  options: PrewarmIosRunnerOptions;
  failurePhase: 'ios_runner_cache_prewarm_failed' | 'ios_runner_session_prewarm_failed';
  task: (options: AppleRunnerPrewarmOptions) => Promise<void>;
}): Promise<void> {
  const { device, options, failurePhase, task } = params;
  const { propagateError = false, ...runnerOptions } = options;
  const prewarm = task(runnerOptions).catch((error: unknown) => {
    emitDiagnostic({
      level: 'warn',
      phase: failurePhase,
      data: {
        deviceId: device.id,
        error: error instanceof Error ? error.message : String(error),
      },
    });
    if (propagateError) {
      throw error;
    }
  });
  void prewarm;
  return prewarm;
}

export async function prepareIosRunner(
  device: DeviceInfo,
  options: PrepareIosRunnerOptions,
): Promise<PrepareIosRunnerResult> {
  validateRunnerDevice(device);
  assertRunnerRequestActive(options.requestId);
  const command = withRunnerCommandId({ command: 'uptime' });
  const provider = resolveAppleRunnerRuntime(device, options);
  if (provider.prepare) {
    return await provider.prepare(device, options);
  }

  const healthStartedAt = Date.now();
  const runner = await provider.runCommand(device, command, options);
  return {
    runner,
    connectMs: 0,
    healthCheckMs: Math.max(0, Date.now() - healthStartedAt),
  };
}

function resolveAppleRunnerRuntime(
  device: DeviceInfo,
  options: { requestId?: string },
): AppleRunnerProvider {
  return resolveAppleRunnerProvider(device, LOCAL_APPLE_RUNNER_RUNTIME, {
    requestId: options.requestId,
  });
}

/**
 * Whether asking this device's runner now would be answered without a startup wait. Only a
 * session in the `ready` state counts: one that is registered but has not answered yet is still
 * starting, so sending it a command would queue behind its connection retries, and one already
 * going away would be asked to work while it is being taken down. Observation paths use this to
 * stay runner-free until the runner is ready.
 */
export function hasLiveIosRunnerSession(
  device: DeviceInfo,
  options: { requestId?: string } = {},
): boolean {
  if (!isIosFamily(device)) return false;
  return resolveAppleRunnerRuntime(device, options).hasLiveSession(device);
}

/** Releases the runner a prewarm started for `device` if no command has used it; false otherwise. */
export async function releaseSpeculativeIosRunnerSessionFor(
  device: DeviceInfo,
  options: { requestId?: string } = {},
): Promise<boolean> {
  if (!isIosFamily(device)) return false;
  const release = resolveAppleRunnerRuntime(device, options).releaseSpeculativeSession;
  return release ? await release(device) : false;
}

const LOCAL_APPLE_RUNNER_RUNTIME = createLocalAppleRunnerProvider(executeRunnerCommand, {
  prepare: prepareLocalIosRunner,
  hasLiveSession: (device) => readRunnerSessionLiveness(device.id)?.liveness === 'ready',
  releaseSpeculativeSession: async (device) => await releaseSpeculativeIosRunnerSession(device.id),
  prewarm: async (device, options) => {
    const { healthCheck, ...runnerOptions } = options;
    if (healthCheck === false) {
      await ensureRunnerSession(device, { ...runnerOptions, speculative: true });
      return;
    }
    await prepareLocalIosRunner(device, {
      ...runnerOptions,
      speculative: true,
    });
  },
});

/**
 * A press series runs through the sequence driver, which stays outside the entry's eager closure
 * until a series is requested.
 */
export async function runApplePressSeries(
  ...args: Parameters<typeof RunnerSequence.runApplePressSeries>
): Promise<Record<string, unknown>> {
  const { runApplePressSeries: run } = await import('./runner-sequence.ts');
  return await run(...args);
}

/** Restores a legacy XCTest device-set redirect; the parser module loads on first use. */
export async function restoreLegacyXctestDeviceSetRedirect(
  ...args: Parameters<typeof LegacyXctestDeviceSet.restoreLegacyXctestDeviceSetRedirect>
): Promise<void> {
  const { restoreLegacyXctestDeviceSetRedirect: restore } =
    await import('./legacy-xctest-device-set.ts');
  await restore(...args);
}

export { runnerListenerEnv } from './runner-contract.ts';

export { RUNNER_XCTESTRUN_CAPTURE_OPTIONS } from './runner-artifact-env.ts';
