import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import {
  runnerRuntimeSlot,
  withKeyedLock,
  Deadline,
  emitRequestProgress,
  emitDiagnostic,
  buildSimctlArgsForDevice,
  runXcrun,
  hostEnvironment,
} from './host.ts';
import { isApplePlatform, isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type { RunnerLogicalLeaseContext } from '@agent-device/contracts/runner-lease-context';
import type { AppleRunnerLifecycleOptions } from './runner-provider.ts';
import { flushRunnerLogAppends, getFreePort, resolveRunnerLaunchLogPath } from './runner-io.ts';
import { RUNNER_STARTUP_TIMEOUT_MS } from './runner-startup-transport.ts';
import {
  assertRunnerStartAdmitsPreparation,
  createRunnerPhaseBudget,
  ensureXctestrunArtifact,
  fenceRunnerStartAdmissionsForTeardown,
  finishRunnerStartAdmission,
  resolveRunnerContainerBundleIds,
  openRunnerStartAdmission,
  prepareXctestrunWithEnv,
  readmitRunnerStartAdmission,
  resolveExpectedRunnerCacheMetadata,
  resolveRunnerDerivedPath,
  retireAllRunnerStartAdmissions,
  runnerStartAdmitsPreparation,
  runnerStartRetiredError,
  type RunnerPhaseBudget,
  type RunnerStartAdmission,
} from './runner-xctestrun.ts';
import { resolveRunnerCacheKey } from './runner-cache-metadata.ts';
import {
  type RunnerCommand,
  mintRunnerToken,
  runnerListenerEnv,
  RUNNER_ERROR_REASONS,
  type RunnerEndpoint,
} from './runner-contract.ts';
import { enrichRunnerStartupFailureWithDeviceStates } from './runner-error-classification.ts';
import { isRunnerReadinessProbeCommand } from './runner-command-traits.ts';
import {
  prepareRunnerLeaseForStartup,
  runnerOwnerToken,
  withRunnerLeaseLock,
  writeRunnerLease,
} from './runner-lease.ts';
import {
  detachRunnerSessionsForShutdown,
  tryAdoptRunnerSessionFromLease,
} from './runner-adoption.ts';
import { buildRunnerSessionXctestrunSuffix } from './runner-artifact-env.ts';
import {
  abortRunnerSessionsAndPrepProcesses,
  cleanupOwnedIosRunnerLease,
  disposeRunnerSession,
  runnerLeaseCleanupAdapter,
  RUNNER_INVALIDATE_WAIT_TIMEOUT_MS,
  stopRunnerPrepProcesses,
  type RunnerDisposalOptions,
} from './runner-disposal.ts';
import {
  buildRunnerSessionId,
  canWorkWithRunnerSession,
  isRunnerMainThreadOccupied,
  resolveRunnerSessionLiveness,
  RunnerCommandAccounting,
  type RunnerSession,
  type RunnerSessionLiveness,
  type RunnerSessionRegistration,
} from './runner-session-types.ts';
import { launchLocalRunner } from './runner-process-launch.ts';
import { isSameRunnerSimulator } from './runner-device-set.ts';
// The start-budget members are read through function-scoped imports: this module sits in the
// façade closures the eager-closure budget holds at its merge-base size, and the budget module is
// only ever needed at a start, never on an import path.
import type { RunnerStartBudget } from './runner-start-budget.ts';

export type { RunnerSession } from './runner-session-types.ts';

export type RunnerSessionOptions = AppleRunnerLifecycleOptions;

const RUNNER_SESSIONS_SLOT = Symbol('apple-runner-sessions');
const RUNNER_SESSION_LOCKS_SLOT = Symbol('apple-runner-session-locks');
// The daemon runtime's registries: two runtimes in one process never see each other's runners.
const runnerSessions = () =>
  runnerRuntimeSlot(RUNNER_SESSIONS_SLOT, () => new Map<string, RunnerSession>());
const runnerSessionLocks = () =>
  runnerRuntimeSlot(RUNNER_SESSION_LOCKS_SLOT, () => new Map<string, Promise<unknown>>());
const RUNNER_STALE_BUNDLE_UNINSTALL_TIMEOUT_MS = 10_000;

function withRunnerSessionLock<T>(deviceId: string, task: () => Promise<T>): Promise<T> {
  return withKeyedLock(runnerSessionLocks(), deviceId, task);
}

export async function ensureRunnerSession(
  device: DeviceInfo,
  options: RunnerSessionOptions,
): Promise<RunnerSession> {
  // This start's admission: the loop that owns the start across retries supplies one, and every
  // other start takes a token for itself. Both are taken synchronously, before the first await and
  // registered with the device, so a teardown beginning in this same turn closes it even while
  // this start queues behind the work another start holds the session lock for (#3220).
  const launcher = options.launcher;
  const ownedAdmission = options.startAdmission;
  const startAdmission = ownedAdmission ?? openRunnerStartAdmission(device.id);
  const start = withRunnerSessionLock(device.id, async () => {
    const { openRunnerStartBudget, reserveRunnerStartOwnerInterest } =
      await import('./runner-start-budget.ts');
    // A start woken after the close that closed its admission has settled did no work under the
    // fence and runs on as the fresh start it always was; one woken WHILE that close still runs
    // is refused here, before it adopts, boots, or builds (#3220).
    readmitRunnerStartAdmission(startAdmission);
    assertRunnerStartAdmitsPreparation(device.id, startAdmission);
    // One budget for the whole start, opened once the lock is held so a start queued behind
    // another does not spend its clock waiting: the reuse check, adoption and the startup itself
    // all read it. The request's cancellation rides with it, so a client
    // disconnect kills the blocking xctestrun build and runner launch (killProcessTree via exec)
    // instead of orphaning them; a caller's own deadline does not, so the start it interrupts is
    // still there for the retry (#2894). A start that outlives its caller is still bounded: once
    // the budget is spent the same signal ends it, the lock is released and the device is usable.
    const budget = openRunnerStartBudget(options);
    // The starting request counts as interested even on the surface that passes no `signal`, so
    // a joiner's cancellation can never outvote the live owner and stop its build (#3220).
    const releaseOwnerInterest = reserveRunnerStartOwnerInterest(startAdmission, options);
    try {
      const existing = runnerSessions().get(device.id);
      if (existing) {
        assertExpectedRunnerSession(existing, options.expectedRunnerSessionId);
        const reusable = await resolveReusableRunnerSession(device, existing, budget.phase);
        if (reusable) {
          reusable.retention?.cancel();
          return reusable;
        }
      }

      if (launcher) {
        assertRunnerSessionMayStart(options.expectedRunnerSessionId);
        const { launchRunnerSession, refuseFailedRunnerPublication } =
          await import('./runner-launched-session.ts');
        const session = await launchRunnerSession(
          device,
          launcher,
          options,
          budget,
          startAdmission.signal,
        );
        try {
          if (budget.phase.signal?.aborted) {
            await disposeRunnerSession(session, { graceful: false });
            budget.phase.signal.throwIfAborted();
          }
          await refuseRetiredRunnerPublication(device, session, startAdmission);
          await refuseFailedRunnerPublication(session);
        } catch (error) {
          if (session.state !== 'stopped') runnerSessions().set(device.id, session);
          throw error;
        }
        runnerSessions().set(device.id, session);
        return session;
      }
      return await withRunnerLeaseLock(
        device.id,
        async () => await startRunnerSessionWithLease(device, options, budget, startAdmission),
      );
    } catch (error) {
      throw budget.exhausted.aborted ? budget.exhausted.reason : error;
    } finally {
      budget.close();
      releaseOwnerInterest();
    }
  });
  const { raceRunnerStartAgainstCaller } = await import('./runner-start-budget.ts');
  return await raceRunnerStartAgainstCaller(
    ownedAdmission ? start : start.finally(() => finishRunnerStartAdmission(startAdmission)),
    startAdmission,
    options.signal,
  );
}

/** How long the device-readiness probe may take, bounded by the startup budget it runs inside. */
const RUNNER_DEVICE_READINESS_BUDGET_MS = 10_000;

const BUILD_XCTESTRUN_TIMING = 'build_xctestrun';
/** Timings measured inside another phase: reported per key, never added to the startup total. */
const NESTED_STARTUP_TIMINGS: ReadonlySet<string> = new Set([BUILD_XCTESTRUN_TIMING]);

async function startRunnerSessionWithLease(
  device: DeviceInfo,
  options: RunnerSessionOptions,
  budget: RunnerStartBudget,
  startAdmission: RunnerStartAdmission,
): Promise<RunnerSession> {
  const startupTimings: Record<string, number> = {};
  const startupBudget = budget.phase;
  const signal = startupBudget.signal;
  const logicalLeaseContext = normalizeRunnerLogicalLeaseContext(
    options.runnerLeaseContext,
    device.id,
  );
  emitDiagnostic({
    level: 'debug',
    phase: 'ios_runner_session_startup',
    data: {
      deviceId: device.id,
      logicalLeaseContext,
    },
  });
  const adopted = await measureRunnerStartupStep(
    startupTimings,
    'adopt_detached_runner',
    async () =>
      await tryAdoptRunnerSessionFromLease(device, {
        budget: startupBudget,
        expectedRunnerSessionId: options.expectedRunnerSessionId,
      }),
  );
  if (adopted) {
    adopted.startupTimings = startupTimings;
    adopted.logicalLeaseContext = logicalLeaseContext;
    // An adoption publishes a runner exactly the way a build does, so it answers to the same
    // gate: a start fenced by a teardown registers its runner into no device (#3220). The
    // runner itself keeps its lease for the next open to adopt.
    assertRunnerStartAdmitsPreparation(device.id, startAdmission);
    runnerSessions().set(device.id, adopted);
    return adopted;
  }
  assertRunnerSessionMayStart(options.expectedRunnerSessionId);
  await measureRunnerStartupStep(startupTimings, 'cleanup_stale_xcodebuild', async () => {
    await prepareRunnerLeaseForStartup(device, runnerLeaseCleanupAdapter, logicalLeaseContext);
  });
  await measureRunnerStartupStep(startupTimings, 'ensure_booted', async () => {
    assertRunnerStartAdmitsPreparation(device.id, startAdmission);
    await ensureBootedIfNeeded(
      device,
      AbortSignal.any([startAdmission.signal, ...(signal ? [signal] : [])]),
    );
  });
  // Device first, host second: both answers can be wrong at once, and the phone's own state is the
  // one the caller can act on without admin rights. Probing the host first would publish only the
  // Mac's reason and hide the device's (#2683).
  // Only a disabled Developer Mode toggle stops the run here; whatever else the device reports rides
  // along onto the build below, because iOS 17+ mounts the developer disk image on demand during
  // build and launch and refusing that state up front would refuse a state this build clears (#2683).
  const deviceStates = await measureRunnerStartupStep(
    startupTimings,
    'verify_device_readiness',
    async () =>
      await (
        await import('./runner-device-readiness.ts')
      ).preflightIosRunnerDeviceReadiness(device, {
        budgetMs: Math.min(
          RUNNER_DEVICE_READINESS_BUDGET_MS,
          startupBudget.deadline?.remainingMs() ?? RUNNER_DEVICE_READINESS_BUDGET_MS,
        ),
        signal,
      }),
  );
  await measureRunnerStartupStep(startupTimings, 'verify_host_dev_tools_security', async () => {
    // Loaded here for the same reason as the device probe above.
    const { assertDevToolsSecurityForIosRunner } = await import('./runner-dev-tools-security.ts');
    await assertDevToolsSecurityForIosRunner(device);
  });
  if (options.cleanStaleBundles) {
    await measureRunnerStartupStep(startupTimings, 'cleanup_stale_bundles', async () => {
      await cleanupStaleSimulatorRunnerBundles(device);
    });
  } else {
    startupTimings.cleanup_stale_bundles = 0;
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_runner_startup_cleanup_stale_bundles_skipped',
    });
  }
  let xctestrunArtifact: Awaited<ReturnType<typeof ensureXctestrunArtifact>>;
  let endpoint: RunnerEndpoint;
  let xctestrunPath: string;
  let jsonPath: string;
  const runnerLogPath = resolveRunnerLaunchLogPath(options.logPath, device.id);
  let runnerProcess: Awaited<ReturnType<typeof launchLocalRunner>>;
  // One catch for everything between here and a runner that answers, because the device's own answer
  // belongs on all of it (#2690 review): a cold build, a warm derived cache that fails at install, and
  // an external xctestrun that never launches are different steps, and a caller told "developer disk
  // image" should not have to know which one this run happened to take.
  try {
    xctestrunArtifact = await measureRunnerStartupStep(
      startupTimings,
      'ensure_xctestrun',
      async () =>
        await ensureXctestrunArtifact(device, {
          ...options,
          startAdmission,
          budget: createRunnerPhaseBudget(
            (await import('./runner-start-budget.ts')).resolveRunnerBuildTimeoutMs(options, budget),
            signal,
          ),
        }),
    );
    startupTimings[BUILD_XCTESTRUN_TIMING] = xctestrunArtifact.buildMs;
    endpoint = await measureRunnerStartupStep(startupTimings, 'allocate_port', async () => ({
      port: await getFreePort(),
      token: mintRunnerToken(),
    }));
    ({ xctestrunPath, jsonPath } = await measureRunnerStartupStep(
      startupTimings,
      'prepare_xctestrun_env',
      async () =>
        await prepareXctestrunWithEnv(
          xctestrunArtifact.xctestrunPath,
          runnerListenerEnv(endpoint),
          buildRunnerSessionXctestrunSuffix({
            deviceId: device.id,
            ownerToken: runnerOwnerToken(),
            port: endpoint.port,
          }),
          { iosXctestEnvDir: options.iosXctestEnvDir },
        ),
    ));
    if (xctestrunArtifact.buildMs > 0) {
      emitRequestProgress({
        type: 'command',
        status: 'progress',
        message: 'Starting XCTest runner...',
      });
    }
    runnerProcess = await measureRunnerStartupStep(
      startupTimings,
      'launch_xcodebuild',
      async () => {
        // Build output reaches this same file through an async append queue, so the offset that marks
        // where this generation's output starts is only trustworthy once those bytes have landed below
        // it; otherwise a queued build line reads as the runner's own failure output (#2681).
        await flushRunnerLogAppends(runnerLogPath).catch(() => {});
        assertRunnerStartAdmitsPreparation(device.id, startAdmission);
        return await launchLocalRunner({
          sessionId: buildRunnerSessionId(device.id, endpoint.port),
          endpoint,
          jsonPath,
          cacheKey: xctestrunArtifact.cacheKey,
          device,
          xctestrunPath,
          derivedPath: xctestrunArtifact.derived,
          signal,
          logPath: runnerLogPath,
          traceLogPath: options.traceLogPath,
          verbose: options.verbose,
        });
      },
    );
  } catch (error) {
    throw enrichRunnerStartupFailureWithDeviceStates(error, deviceStates);
  }
  const { lease, sessionId } = runnerProcess.launch.local;
  const session: RunnerSession = {
    sessionId,
    device,
    deviceId: device.id,
    endpoint,
    xctestrunArtifact,
    runnerLogPath,
    launch: runnerProcess.launch,
    state: 'starting',
    commandCharges: new RunnerCommandAccounting(),
    startupRetryWake: runnerProcess.startupRetryWake,
    launchDeadline: Deadline.fromTimeoutMs(
      (await import('./runner-start-budget.ts')).resolveRunnerLaunchReadinessMs(budget),
    ),
    startupTimings,
    startupDeviceStates: deviceStates,
    logicalLeaseContext,
    speculative: options.speculative === true,
  };
  if (signal?.aborted) {
    await disposeRunnerSession(session, {
      graceful: false,
      waitTimeoutMs: RUNNER_INVALIDATE_WAIT_TIMEOUT_MS,
      leaseLockHeld: true,
    });
    throw createRequestCanceledError();
  }
  // Publication is the second gate: a start whose preparation was admitted before a teardown
  // must not register a runner into the device that teardown is settling, or into the fresh
  // start a later open has already begun (#3220).
  await refuseRetiredRunnerPublication(device, session, startAdmission);
  try {
    writeRunnerLease(lease);
  } catch (error) {
    await stopRunnerSessionInternal(device.id, session, {
      graceful: false,
      waitTimeoutMs: RUNNER_INVALIDATE_WAIT_TIMEOUT_MS,
      leaseLockHeld: true,
    });
    throw error;
  }
  runnerSessions().set(device.id, session);
  return session;
}

/**
 * Refuses a launched runner whose start lost admission while it was building: the publication
 * a fenced start would make lands on a device teardown is settling or a fresh start already
 * owns, so the launch this start already paid for is its own to stop, and it stops it under
 * the lease lock the start still holds (#3220).
 */
async function refuseRetiredRunnerPublication(
  device: DeviceInfo,
  session: RunnerSession,
  startAdmission: RunnerStartAdmission,
): Promise<void> {
  if (runnerStartAdmitsPreparation(device.id, startAdmission)) return;
  await disposeRunnerSession(session, {
    graceful: false,
    waitTimeoutMs: RUNNER_INVALIDATE_WAIT_TIMEOUT_MS,
    leaseLockHeld: true,
  });
  throw runnerStartRetiredError(startAdmission.retired ?? 'device_teardown');
}

export function assertExpectedRunnerSession(
  session: Pick<RunnerSession, 'sessionId'> | undefined,
  expectedRunnerSessionId: string | undefined,
): void {
  if (expectedRunnerSessionId !== undefined && session?.sessionId !== expectedRunnerSessionId) {
    throw runnerSessionOwnershipChanged();
  }
}

function assertRunnerSessionMayStart(expectedRunnerSessionId: string | undefined): void {
  if (expectedRunnerSessionId !== undefined) throw runnerSessionOwnershipChanged();
}

function runnerSessionOwnershipChanged(): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'Apple runner session ownership changed before command dispatch',
    { reason: RUNNER_ERROR_REASONS.sessionOwnershipChanged.reason },
  );
}

/** Whether a registered session can serve this device; one that cannot is stopped when it must be. */
async function isRunnerSessionServing(
  device: DeviceInfo,
  existing: RunnerSession,
): Promise<boolean> {
  if (existing.state === 'draining') {
    await stopRunnerSessionInternal(device.id, existing, { graceful: false });
    return false;
  }
  const liveness = readRunnerSessionLivenessFor(existing);
  if (liveness === 'gone') {
    await measureRunnerStartupStep({}, 'stop_stale_session', async () => {
      await stopRunnerSessionInternal(device.id, existing, {
        graceful: false,
        waitTimeoutMs: RUNNER_INVALIDATE_WAIT_TIMEOUT_MS,
      });
    });
    return false;
  }
  // A registered session already being taken down or already handed off is not usable, even when
  // its runner process is still there for a moment while disposal works.
  if (liveness !== 'starting' && liveness !== 'ready') return false;
  if (liveness === 'starting' && existing.launchDeadline?.isExpired()) {
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_runner_session_invalidated',
      data: {
        deviceId: device.id,
        sessionId: existing.sessionId,
        reason: 'runner_launch_budget_exhausted',
      },
    });
    await measureRunnerStartupStep({}, 'stop_expired_starting_session', async () => {
      await stopRunnerSessionInternal(device.id, existing, {
        graceful: false,
        waitTimeoutMs: RUNNER_INVALIDATE_WAIT_TIMEOUT_MS,
      });
    });
    return false;
  }
  if (isSameRunnerSimulator(existing.device, device)) return true;
  await measureRunnerStartupStep({}, 'stop_other_simulator_set_session', async () => {
    await stopRunnerSessionInternal(device.id, existing);
  });
  return false;
}

async function resolveReusableRunnerSession(
  device: DeviceInfo,
  existing: RunnerSession,
  startupBudget: RunnerPhaseBudget,
): Promise<RunnerSession | null> {
  if (!(await isRunnerSessionServing(device, existing))) return null;

  const existingArtifact = existing.xctestrunArtifact;
  if (!existing.launch.local || existingArtifact?.cache === 'external') {
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_runner_session_reuse',
      data: {
        deviceId: device.id,
        sessionId: existing.sessionId,
        ready: existing.state === 'ready',
        cache: existingArtifact?.cache,
        logicalLeaseContext: existing.logicalLeaseContext,
      },
    });
    return existing;
  }

  const expectedMetadata = resolveExpectedRunnerCacheMetadata(device, undefined, startupBudget);
  const expectedDerived = resolveRunnerDerivedPath(device, expectedMetadata);
  const expectedCacheKey = resolveRunnerCacheKey(expectedMetadata);
  if (
    existingArtifact?.derived !== expectedDerived ||
    existingArtifact.cacheKey !== expectedCacheKey
  ) {
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_runner_session_artifact_stale',
      data: {
        deviceId: device.id,
        sessionId: existing.sessionId,
        currentDerived: existingArtifact?.derived,
        expectedDerived,
        currentCacheKey: existingArtifact?.cacheKey,
        expectedCacheKey,
      },
    });
    await measureRunnerStartupStep({}, 'stop_stale_artifact_session', async () => {
      await stopRunnerSessionInternal(device.id, existing);
    });
    return null;
  }

  emitDiagnostic({
    level: 'debug',
    phase: 'ios_runner_session_reuse',
    data: {
      deviceId: device.id,
      sessionId: existing.sessionId,
      ready: existing.state === 'ready',
      logicalLeaseContext: existing.logicalLeaseContext,
    },
  });
  return existing;
}

async function cleanupStaleSimulatorRunnerBundles(device: DeviceInfo): Promise<void> {
  if (device.kind !== 'simulator') {
    return;
  }

  await Promise.allSettled(
    resolveRunnerContainerBundleIds(hostEnvironment().env).map(async (bundleId) => {
      // Best-effort cleanup only; xcodebuild may still be able to install.
      await uninstallStaleSimulatorRunnerBundle(device, bundleId);
    }),
  );
}

async function uninstallStaleSimulatorRunnerBundle(
  device: DeviceInfo,
  bundleId: string,
): Promise<void> {
  try {
    await runXcrun(buildSimctlArgsForDevice(device, ['uninstall', device.id, bundleId]), {
      allowFailure: true,
      timeoutMs: RUNNER_STALE_BUNDLE_UNINSTALL_TIMEOUT_MS,
    });
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_runner_startup_cleanup_stale_bundle_failed',
      data: {
        deviceId: device.id,
        bundleId,
        timeoutMs: RUNNER_STALE_BUNDLE_UNINSTALL_TIMEOUT_MS,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

/**
 * The one reader of what is registered for a device: the session's state plus the one fact the
 * session cannot know itself — whether its runner process is still there. `null` means nothing is
 * registered, which is its own answer: there is no session to wait for or tear down.
 */
export function readRunnerSessionLiveness(deviceId: string): RunnerSessionRegistration | null {
  const session = runnerSessions().get(deviceId);
  if (!session) return null;
  return {
    sessionId: session.sessionId,
    liveness: readRunnerSessionLivenessFor(session),
  };
}

function readRunnerSessionLivenessFor(session: RunnerSession): RunnerSessionLiveness {
  return resolveRunnerSessionLiveness({
    state: session.state,
    processRunning: session.launch.isRunning(),
  });
}

export async function invalidateRunnerSession(
  session: RunnerSession,
  reason: string,
): Promise<void> {
  await withRunnerSessionLock(session.deviceId, async () => {
    if (runnerSessions().get(session.deviceId) !== session) return;
    // A session already being torn down, or already torn down, is never disposed a second time
    // for a later reason; the reason-coded diagnostic below reports why this call was made.
    if (!canWorkWithRunnerSession(session)) return;
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_runner_session_invalidated',
      data: {
        deviceId: session.deviceId,
        sessionId: session.sessionId,
        reason,
      },
    });
    await stopRunnerSessionInternal(session.deviceId, session, {
      graceful: false,
      waitTimeoutMs: RUNNER_INVALIDATE_WAIT_TIMEOUT_MS,
    });
  });
}

async function stopRunnerSessionInternal(
  deviceId: string,
  sessionOverride?: RunnerSession,
  options: RunnerDisposalOptions = {},
): Promise<void> {
  const session = sessionOverride ?? runnerSessions().get(deviceId);
  if (!session) return;
  // A failed managed termination still owns its endpoint and must be retried before replacement.
  if (!canWorkWithRunnerSession(session) && session.state !== 'draining') return;
  await disposeRunnerSession(session, options);
  if (runnerSessions().get(deviceId) === session) {
    runnerSessions().delete(deviceId);
  }
}

async function stopRetainedRunner(
  session: RunnerSession,
  retention: NonNullable<RunnerSession['retention']>,
  reason: 'idle_timeout' | 'listener_lost',
): Promise<void> {
  await withRunnerSessionLock(session.deviceId, async () => {
    if (runnerSessions().get(session.deviceId) !== session || session.retention !== retention)
      return;
    emitDiagnostic({
      level: reason === 'listener_lost' ? 'warn' : 'info',
      phase: reason === 'listener_lost' ? 'ios_runner_warm_stop' : 'ios_runner_idle_stop',
      data: { deviceId: session.deviceId, sessionId: session.sessionId, reason },
    });
    await stopRunnerSessionInternal(session.deviceId, session, {
      graceful: reason !== 'listener_lost',
      waitTimeoutMs: RUNNER_INVALIDATE_WAIT_TIMEOUT_MS,
    });
  });
}

/**
 * Arms the bounded idle stop for a runner prepare started that no app session has claimed yet.
 * Close's retention owns that timer for a runner which served a session; this is the entry for one
 * which never did, so `prepare` during setup cannot hold a device open past its idle window when
 * the flow stops before `open`. Only a local iOS-family Simulator runner is bounded here: a
 * physical device's runner is expensive to restart and keeps its existing lifecycle. The first
 * command reuses this session through the start path, which cancels the timer.
 */
export async function retainPreparedIosRunnerSession(
  deviceId: string,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  await withRunnerSessionLock(deviceId, async () => {
    const session = runnerSessions().get(deviceId);
    if (!session || !isIdleBoundedSimulatorRunner(session.device)) return;
    const { retainRunnerSession } = await import('./runner-retention.ts');
    await retainRunnerSession(
      session,
      (retention, reason) => stopRetainedRunner(session, retention, reason),
      env,
    );
  });
}

function isIdleBoundedSimulatorRunner(device: DeviceInfo): boolean {
  return device.kind === 'simulator' && isIosFamily(device);
}

/** The first command that is not a readiness probe makes the session the caller's, not a guess. */
export function markRunnerSessionServed(
  session: Pick<RunnerSession, 'speculative'>,
  command: RunnerCommand,
): void {
  if (session.speculative && !isRunnerReadinessProbeCommand(command)) {
    session.speculative = false;
  }
}

/**
 * Stops the runner a prewarm started when no command has used it yet, so a proven
 * observation-only plan retains nothing it did not ask for. A runner that served a command is
 * the session's working runner and stays under the idle-stop policy.
 */
export async function releaseSpeculativeIosRunnerSession(deviceId: string): Promise<boolean> {
  // Under the session lock: a prewarm still starting holds it and registers its session only
  // when the start completes, so the release queues behind that start instead of missing it.
  return await withRunnerSessionLock(deviceId, async () => {
    const session = runnerSessions().get(deviceId);
    if (!session?.speculative) return false;
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_runner_speculative_released',
      data: {
        deviceId,
        sessionId: session.sessionId,
        ready: session.state === 'ready',
      },
    });
    await stopRunnerSession(deviceId);
    return true;
  });
}

export async function stopIosRunnerSession(deviceId: string): Promise<void> {
  await stopRunnerSession(deviceId, () =>
    withRunnerLeaseLock(deviceId, () => cleanupOwnedIosRunnerLease(deviceId)),
  );
}

export async function stopRunnerSession(
  deviceId: string,
  cleanupOrphan?: () => Promise<void>,
): Promise<void> {
  const settle = fenceRunnerStartAdmissionsForTeardown(deviceId);
  await stopRunnerSessionDevice(deviceId, settle, cleanupOrphan);
}

async function stopRunnerSessionDevice(
  deviceId: string,
  fenceSettle: () => void,
  cleanupOrphan?: () => Promise<void>,
): Promise<void> {
  try {
    await withRunnerSessionLock(deviceId, async () => {
      const session = runnerSessions().get(deviceId);
      await stopRunnerSessionInternal(deviceId, session, {
        graceful:
          session?.state === 'ready' &&
          !isRunnerMainThreadOccupied(session) &&
          !session.listenerWatch?.lost,
      });
      await cleanupOrphan?.();
      fenceSettle();
    });
  } finally {
    fenceSettle();
  }
}

export async function releaseIosRunnerOnClose(
  deviceId: string,
  options: { retain: boolean },
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  await releaseRunnerOnClose(deviceId, options, env, () =>
    withRunnerLeaseLock(deviceId, () => cleanupOwnedIosRunnerLease(deviceId)),
  );
}

/** Retires startup recovery at close; only a serving, observed generation can remain idle. */
export async function releaseRunnerOnClose(
  deviceId: string,
  options: { retain: boolean },
  env?: NodeJS.ProcessEnv,
  cleanupOrphan?: () => Promise<void>,
): Promise<void> {
  const candidate = runnerSessions().get(deviceId);
  const busyAtClose = isRunnerMainThreadOccupied(candidate);
  const settleFence = fenceRunnerStartAdmissionsForTeardown(deviceId);
  try {
    if (options.retain && candidate?.state === 'ready' && !busyAtClose) {
      const retained = await withRunnerSessionLock(deviceId, async () => {
        const session = runnerSessions().get(deviceId);
        if (!session) return false;
        const { retainRunnerSession } = await import('./runner-retention.ts');
        if (
          await retainRunnerSession(
            session,
            (retention, reason) => stopRetainedRunner(session, retention, reason),
            env,
          )
        ) {
          settleFence();
          return true;
        }
        emitDiagnostic({
          level: 'info',
          phase: isRunnerMainThreadOccupied(session)
            ? 'ios_runner_retain_skipped_busy'
            : 'ios_runner_retain_skipped',
          data: { deviceId, sessionId: session.sessionId, state: session.state },
        });
        return false;
      });
      if (retained) return;
    } else if (options.retain && busyAtClose && candidate) {
      emitDiagnostic({
        level: 'info',
        phase: 'ios_runner_retain_skipped_busy',
        data: { deviceId, sessionId: candidate.sessionId, state: candidate.state },
      });
    }
    await stopRunnerPrepProcesses(deviceId);
    await stopRunnerSessionDevice(deviceId, settleFence, cleanupOrphan);
  } finally {
    settleFence();
  }
}

export async function abortAllIosRunnerSessions(): Promise<void> {
  // The same fence a close raises, for every device at once: the prep sweep the abort performs is
  // one-shot, so an in-flight start that would answer it with another build is refused before the
  // sweep runs, and stays refused until the sweep settles (#3220).
  const activeSessions = Array.from(runnerSessions().values());
  const settleFences = retireAllRunnerStartAdmissions(
    activeSessions.map((session) => session.deviceId),
  );
  try {
    const failures: unknown[] = [];
    await abortRunnerSessionsAndPrepProcesses(activeSessions).catch((error: unknown) => {
      failures.push(error);
    });
    await Promise.allSettled(runnerSessionLocks().values());
    const unpublished = [...runnerSessions().values()].filter(
      (session) => !activeSessions.includes(session),
    );
    await abortRunnerSessionsAndPrepProcesses(unpublished).catch((error: unknown) => {
      failures.push(error);
    });
    for (const session of [...activeSessions, ...unpublished]) {
      if (session.state === 'stopped' && runnerSessions().get(session.deviceId) === session) {
        runnerSessions().delete(session.deviceId);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Runner shutdown failed');
  } finally {
    // The abort settles even on its error path, so no device stays fenced past this teardown.
    settleFences();
  }
}

// The detach decision itself lives in runner-adoption.ts beside the adoption it hands off to
// (#2681); detached active generations leave the registry. Idle retained generations stay
// owned until shutdown stops them.
export async function detachIosRunnerSessionsForShutdown(): Promise<string[]> {
  return await detachRunnerSessionsForShutdown(runnerSessions(), (deviceId) => {
    runnerSessions().delete(deviceId);
  });
}

/** Stops every remaining runner and names the devices it owned. */
export async function stopAllIosRunnerSessions(): Promise<string[]> {
  const owned = [...runnerSessions().keys()];
  // This is the daemon's teardown: the fence spans the whole sweep, not just the abort, so a
  // start that began while the per-session stops ran meets a closed admission at its next gate
  // instead of answering the final prep sweep with another build (#3220).
  const settleFences = retireAllRunnerStartAdmissions(runnerSessions().keys());
  try {
    const failures: unknown[] = [];
    await abortAllIosRunnerSessions().catch((error: unknown) => {
      failures.push(error);
    });
    const pending = Array.from(runnerSessions().keys());
    const stopped = await Promise.allSettled(
      pending.map(async (deviceId) => {
        await stopRunnerSession(deviceId);
      }),
    );
    failures.push(
      ...stopped.filter((result) => result.status === 'rejected').map((result) => result.reason),
    );
    await stopRunnerPrepProcesses().catch((error: unknown) => {
      failures.push(error);
    });
    if (failures.length) throw new AggregateError(failures, 'Runner shutdown failed');
    return owned;
  } finally {
    settleFences();
  }
}

async function ensureBootedIfNeeded(device: DeviceInfo, signal?: AbortSignal): Promise<void> {
  if (device.kind !== 'simulator') return;
  if (device.booted) {
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_runner_startup_ensure_booted_skipped',
      data: { deviceId: device.id },
    });
    // Loaded at a start only, outside the Apple facades' eager import closure.
    const { assertBootedSimulatorStillListed } = await import('./runner-simulator-presence.ts');
    await assertBootedSimulatorStillListed(device, signal);
    return;
  }
  await ensureBooted(device, signal);
}

async function ensureBooted(device: DeviceInfo, signal?: AbortSignal): Promise<void> {
  await runXcrun(buildSimctlArgsForDevice(device, ['bootstatus', device.id, '-b']), {
    timeoutMs: RUNNER_STARTUP_TIMEOUT_MS,
    signal,
  });
}

export function validateRunnerDevice(device: DeviceInfo): void {
  if (!isApplePlatform(device.platform)) {
    throw new AppError(
      'UNSUPPORTED_PLATFORM',
      `Unsupported platform for iOS runner: ${device.platform}`,
    );
  }
  if (device.kind !== 'simulator' && device.kind !== 'device') {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `Unsupported iOS device kind for runner: ${device.kind}`,
    );
  }
}

/** Run an exchange against the owned session and complete fatal invalidation before returning. */
export async function executeRunnerCommandWithSession(
  device: DeviceInfo,
  session: RunnerSession,
  command: RunnerCommand,
  logPath: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
  foregroundProbe?: true,
): Promise<Record<string, unknown>> {
  emitRunnerStartupTimings(session, command.command);
  const { executeRunnerExchange } = await import('./runner-exchange.ts');
  const data = await executeRunnerExchange(
    device,
    session,
    command,
    logPath,
    timeoutMs,
    (reason) => invalidateRunnerSession(session, reason),
    signal,
    foregroundProbe,
  );
  if (runnerSessions().get(device.id) === session && session.state === 'ready') {
    const { observeRunnerListener } = await import('./runner-retention.ts');
    observeRunnerListener(session, () => {
      const retention = session.retention;
      if (retention) return stopRetainedRunner(session, retention, 'listener_lost');
    });
  }
  return data;
}

async function measureRunnerStartupStep<T>(
  timings: Record<string, number>,
  phase: string,
  task: () => Promise<T> | T,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await task();
  } finally {
    const durationMs = Date.now() - startedAt;
    timings[phase] = durationMs;
    emitDiagnostic({
      level: 'debug',
      phase: `ios_runner_startup_${phase}`,
      durationMs,
    });
  }
}

function emitRunnerStartupTimings(session: RunnerSession, command: string): void {
  if (session.startupTimingsReported || !session.startupTimings) return;
  session.startupTimingsReported = true;
  const totalMs = Object.entries(session.startupTimings).reduce(
    (sum, [phase, ms]) => (NESTED_STARTUP_TIMINGS.has(phase) ? sum : sum + ms),
    0,
  );
  emitDiagnostic({
    level: 'info',
    phase: 'ios_runner_session_startup_timings',
    durationMs: totalMs,
    data: {
      command,
      sessionId: session.sessionId,
      ready: session.state === 'ready',
      logicalLeaseContext: session.logicalLeaseContext,
      timings: session.startupTimings,
    },
  });
}

function normalizeRunnerLogicalLeaseContext(
  context: RunnerLogicalLeaseContext | undefined,
  deviceKey: string,
): RunnerLogicalLeaseContext | undefined {
  if (!context) return undefined;
  const normalized = {
    leaseId: readOptionalContextString(context.leaseId),
    clientId: readOptionalContextString(context.clientId),
    tenantId: readOptionalContextString(context.tenantId),
    runId: readOptionalContextString(context.runId),
    leaseProvider: readOptionalContextString(context.leaseProvider),
    deviceKey: readOptionalContextString(context.deviceKey) ?? deviceKey,
  };
  const entries = Object.entries(normalized).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function readOptionalContextString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}
