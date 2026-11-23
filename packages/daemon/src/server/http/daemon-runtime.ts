import type { ExpiryProviderSettlement } from '../lease-session-end.ts';
import type { ComposeDaemonRuntimeDeps } from './daemon-runtime-deps.ts';
import { recoverAppLogResourcesAfterDaemonLock } from '@agent-device/capture-kit/app-log-resource-recovery';
import { resolveSessionRequestLogPath } from '@agent-device/daemon-contracts/session-artifact-paths';
import {
  createClaimRecoveryDisposalTracker,
  createOwnerScopedDeviceClaimReconciler,
  createRecoveryPlatformScope,
} from '@agent-device/daemon-contracts/device-claim-recovery';
import crypto from 'node:crypto';
import {
  asAppError,
  AppError,
  normalizeError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { SessionStore } from '../../core/session-store.ts';
import {
  DAEMON_CAPABILITIES,
  admitDaemonStateRoot,
  resolveDaemonPaths,
  resolveDaemonServerMode,
  type DaemonRuntimeOwnership,
} from '@agent-device/daemon-contracts/daemon-resolution';
import { trackDownloadableArtifact } from '../../resources/artifact-tracking.ts';
import { installProviderDeviceAdmission } from '../../core/provider-device-admission.ts';
import {
  loadDaemonPolicy,
  type DaemonPolicy,
} from '@agent-device/daemon-contracts/daemon-policy-file';
import { assertDaemonPolicyAllowsCapability } from '../../core/daemon-policy.ts';
import { installInteractorResolution } from '../../core/interactor-resolution.ts';
import { RUNTIME_GATEWAY_REASONS } from '../../core/runtime-admission.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import {
  createExpiredProviderLeaseReleaser,
  leaseReleaseDiagnosticEvent,
} from '../provider-lease-expiry.ts';
import { createRequestHandler } from '../request-router.ts';
import { getLeaseRegistryExecutionLocks } from '../request-execution-scope.ts';
import type { LeaseEndReason } from '../../sessions/lease-lifecycle.ts';
import { settleExpiredSession } from '../../sessions/session-teardown.ts';
import { resolveDaemonSessionTeardownTimeoutMs } from '../../sessions/session-teardown-budget.ts';
import { finalizeDaemonSessionApplicationLifecycle } from '../application-lifecycle-recovery.ts';
import { runtimeHintsClearInput } from '../../sessions/session-runtime.ts';
import {
  closeDaemonServers,
  teardownDaemonSessionForShutdown,
  teardownDaemonSessions,
  type WritableOutput,
  createPluginClose,
  createStartupRollback,
  type ShutdownReport,
  type StartupRollback,
} from './server-shutdown.ts';
import type { DaemonInvokeFn } from '../../core/daemon-request.ts';
import type { SessionRef } from '../../core/session-state.ts';
import {
  createDaemonIdleReap,
  createDaemonLifecycleAdmission,
} from '../../sessions/server/daemon-idle-reap.ts';
import { withDaemonDiagnosticsScope } from '@agent-device/daemon-contracts/daemon-diagnostics-scope';
import { createSessionIdleExpiry } from './daemon-session-idle-expiry.ts';
import { resolveSessionIdleExpiryMs } from '../session-idle-expiry.ts';
import { finalizeDaemonLeases } from './daemon-lease-finalizer.ts';
import { processOwnsActiveDeviceClaim } from '@agent-device/daemon-contracts/device-claims';
import { createDaemonShutdownClaimLedger } from './daemon-shutdown-claims.ts';
import { createAudioProbeAdmissionLedger } from '@agent-device/capture-kit/audio-probe-admission-ledger';
import { createPerfCaptureAdmissionLedger } from '@agent-device/capture-kit/perf-capture-admission-ledger';
import { createScreenRecordingAdmissionLedger } from '@agent-device/capture-kit/screen-recording-admission-ledger';
import { withCommandHost } from '@agent-device/host-kit/command';
import { cancelAllRequests } from '@agent-device/host-kit/request';
import {
  createRuntimeStateHandle,
  type RuntimeStateHandle,
} from '@agent-device/host-kit/runtime-slots';
import { emitDiagnostic, type ResourceDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { DaemonCodeOrigin } from '@agent-device/host-kit/code-signature';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  readCurrentOwnerIdentity,
  reapOwnedProcessRecordsAtStartup,
  type OwnerIdentity,
} from '@agent-device/host-kit/process';
import { isEnvTruthy } from '@agent-device/host-kit/retry';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import {
  parseIntegerEnv,
  readVersion,
  resolveDaemonCodeOrigin,
  resolveDaemonCodeSignature,
} from './server-lifecycle.ts';
import {
  tryAcquireDaemonRegistration,
  DAEMON_STARTUP_EXIT_CODES,
  type DaemonRegistrationOwner,
} from '@agent-device/daemon-contracts/daemon-registration-owner';
import type { DaemonStartupProgress } from '@agent-device/daemon-contracts/daemon-startup-phases';
import { retainPngWorker } from '@agent-device/capture-kit/png-worker-client';
import { openWebSessionNames } from '../../sessions/web-session-names.ts';
import { createAppLogAdmissionLedger } from '../../resources/app-log-admission-ledger.ts';

const DAEMON_REGISTRATION_REASONS = {
  // Another daemon holds this state directory, or its registration could not be proven free, so
  // this daemon did not start; `details.status` says which.
  refused: { reason: 'daemon_registration_refused' },
} as const satisfies ReasonTable<'daemon lifecycle'>;

const DAEMON_LEASE_RELEASE_TIMEOUT_MS = 1_000;
const LEASE_EXPIRY_SWEEP_INTERVAL_MS = 1_000;
const DAEMON_PNG_WORKER_TERMINATE_TIMEOUT_MS = 1_000;
const DAEMON_PLATFORM_OWNER_SHUTDOWN_TIMEOUT_MS = 5_000;
const DAEMON_PROVIDER_RELEASE_DRAIN_TIMEOUT_MS = 2_000;
// A handler that ignores cancellation must not hold `close()` forever; past this it is reported
// abandoned and the registration stays held while the process lives.
const DAEMON_REQUEST_DRAIN_TIMEOUT_MS = 5_000;
// An orphaned `simctl recordVideo` releases the host-wide recording lock only after it finishes
// finalizing on SIGINT; force-killing it sooner leaves every later recording failing with EBUSY
// (#2170). Bound the grace to the recorder purpose, so daemon startup stays under the client budget.
const DAEMON_RECORDING_REAP_TERM_TIMEOUT_MS = 5_000;

export type DaemonRuntimeOptions = {
  host: HostEnvironment;
  stdout?: WritableOutput;
  stderr?: WritableOutput;
  /** The root's runtime composition, as a factory so the server owns paths, policy, and store. */
  composeDeps: ComposeDaemonRuntimeDeps;
  /** Shutdown time budgets, for hosts and tests that need other than the defaults. */
  shutdownBudgets?: { requestDrainMs?: number; pluginMs?: number; ownerMs?: number };
  /**
   * Who owns this process. A host that started this runtime in its own process passes `embedded`: the
   * record says so, no idle timer ends the runtime, and only the host closes it. Defaults to a detached
   * daemon. `unknown` is not offered: it is what a reader answers for a
   * record it cannot place, and a runtime always knows which of these two it is.
   */
  ownership?: DaemonRuntimeOwnership;
  /** The daemon code an embedder loaded; its process entry belongs to the host application. */
  codeIdentity?: { origin: DaemonCodeOrigin; codeSignature?: string };
  /** Receives each startup phase; the detached daemon entry passes its launch channel here. */
  startupProgress?: DaemonStartupProgress;
};

export type DaemonRuntimeController = {
  /** The runtime process lifetime used in its registration and lifecycle protocol. */
  identity: Readonly<OwnerIdentity>;
  httpPort?: number;
  socketPort?: number;
  /**
   * Closes the runtime. Concurrent and repeated calls share one close, whose report every caller
   * receives. The runtime never exits the process: the executable owns signals and exit codes.
   */
  close: (options?: { cause?: unknown }) => Promise<ShutdownReport>;
  /** Settles once the runtime has closed, whoever closed it (an idle reap closes it unasked). */
  closed: Promise<ShutdownReport>;
  /** Runs `fn` as this runtime, for code that serves it from outside its own callbacks. */
  run: <T>(fn: () => T) => T;
  token: string;
};

/**
 * Thrown by {@link startDaemonRuntime} when the daemon must not run: its policy is unusable,
 * another daemon owns the state dir, or the host denied its loopback listen. `details.exitCode` is
 * the code the executable exits with.
 */
export function daemonStartupExitCode(error: unknown): number {
  const exitCode = asAppError(error).details?.exitCode;
  return typeof exitCode === 'number' ? exitCode : 1;
}

/**
 * Starts one daemon runtime: the single entered runtime-state store, the command host, then the
 * composition and servers built inside both. Every read of per-runtime state (requests, close,
 * timers the startup spawns) runs within this handle, so two runtimes in one process never share
 * it and no module exposes a store of its own (#3794).
 */
export async function startDaemonRuntime(
  options: DaemonRuntimeOptions,
): Promise<DaemonRuntimeController> {
  const runtimeOptions = {
    ...options,
    codeIdentity: options.codeIdentity ?? {
      origin: resolveDaemonCodeOrigin(),
      codeSignature: resolveDaemonCodeSignature(),
    },
  };
  const runtimeState = createRuntimeStateHandle();
  return await runtimeState.run(
    async () =>
      await withCommandHost({ host: options.host, requestEnv: undefined }, async () => {
        const rollback = createStartupRollback();
        rollback.onRollback(() => runtimeState.dispose());
        try {
          return await startDaemonRuntimeOnHost(runtimeOptions, rollback, runtimeState);
        } catch (error) {
          await rollback.run();
          throw error;
        }
      }),
  );
}

async function startDaemonRuntimeOnHost(
  options: DaemonRuntimeOptions & {
    codeIdentity: NonNullable<DaemonRuntimeOptions['codeIdentity']>;
  },
  rollback: StartupRollback,
  runtimeState: RuntimeStateHandle,
): Promise<DaemonRuntimeController> {
  const { host } = options;
  const { env } = host;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  // Function-scoped import: these helpers stay out of the daemon entry's eager closure (ADR 0019).
  const {
    armDaemonMetadataLossWatch,
    emitDaemonDiagnostic,
    finishDaemonRegistration,
    flushDaemonStartupDiagnostics,
    reportPluginStartupFailures,
  } = await import('./daemon-startup-diagnostics.ts');
  const daemonPaths = resolveDaemonPaths(env.AGENT_DEVICE_STATE_DIR, { env, cwd: host.cwd });
  const { baseDir, infoPath, logPath, sessionsDir } = daemonPaths;
  // A daemon from another build, or embedded, reaches the root without the launcher's admission.
  admitDaemonStateRoot({ paths: daemonPaths, mode: 'establish' });
  const daemonServerMode = resolveDaemonServerMode(env.AGENT_DEVICE_DAEMON_SERVER_MODE);
  const retainArtifacts = isEnvTruthy(env.AGENT_DEVICE_RETAIN_ARTIFACTS);
  // ADR 0029: a policy that cannot be read or validated stops startup; the daemon never runs
  // with a weaker policy than its operator named. The server loads it before composing any
  // runtime, so no capability is ever built under a policy that failed validation.
  const daemonPolicy: DaemonPolicy | undefined = loadDaemonPolicy(env, host.cwd);
  // Derived here, beside the policy it reads: the server hands the same refusal to the root's
  // composition, so a runtime can never be built without the operator's shutdown gate.
  const assertShutdownAllowed = daemonPolicy
    ? () => assertDaemonPolicyAllowsCapability(daemonPolicy, 'device-shutdown')
    : undefined;

  const sessionStore = new SessionStore(sessionsDir, host);
  const deps = await options.composeDeps({
    host,
    baseDir,
    sessionsDir,
    assertShutdownAllowed,
    resolveSessionDir: (sessionId) => sessionStore.resolveSessionDir(sessionId),
    resolveSessionArtifacts: (sessionId) => ({
      outputPath: sessionStore.resolveAppLogPath(sessionId),
      pidPath: sessionStore.resolveAppLogPidPath(sessionId),
    }),
    openWebSessionNames: () => openWebSessionNames(sessionStore),
  });
  const appLogAdmissionLedger = createAppLogAdmissionLedger();
  const audioProbeAdmissionLedger = createAudioProbeAdmissionLedger();
  const perfCaptureAdmissionLedger = createPerfCaptureAdmissionLedger();
  const screenRecordingAdmissionLedger = createScreenRecordingAdmissionLedger();
  const version = readVersion();
  const token = crypto.randomBytes(24).toString('hex');
  const daemonIdentity = readCurrentOwnerIdentity();
  const { codeIdentity } = options;
  const requestDrainTimeoutMs =
    options.shutdownBudgets?.requestDrainMs ?? DAEMON_REQUEST_DRAIN_TIMEOUT_MS;
  // The registry is the one plugin cleanup owner: closing it shuts each runtime down, then disposes
  // the plugin, and it is idempotent, so the final close, a startup rollback and the last release
  // all go through the same call.
  const pluginClose = createPluginClose({
    close: deps.shutdownProviderRuntimes,
    inventory: deps.pluginInventory,
    timeoutMs: options.shutdownBudgets?.pluginMs,
  });
  rollback.onRollback(async () => {
    await pluginClose.close();
  });
  const deviceRuntimeGateway = deps.deviceRuntimeGateway;
  const applicationLifecycle = deviceRuntimeGateway.applicationLifecycle;
  if (!applicationLifecycle) {
    throw new AppError('COMMAND_FAILED', 'Platform lifecycle gateway is not configured.', {
      reason: RUNTIME_GATEWAY_REASONS.missing.reason,
    });
  }
  installProviderDeviceAdmission(deps.providerDeviceAdmission);
  installInteractorResolution(deps.interactorResolution);
  const { createLeaseSessionEnd } = await import('../lease-session-end.ts');
  const expiredProviderLeaseReleaser = createExpiredProviderLeaseReleaser({
    leaseLifecycleProvider: deps.leaseLifecycleProvider,
    providerRuntimeIds: deps.providerRuntimeIds,
    recoverExpiredLease: deps.recoverExpiredLease,
    stateDir: baseDir,
    recoverableProviderIds: deps.recoverableProviderIds,
    onRecovered: (lease) => leaseRegistry.reserveExpiredLease(lease, true),
    onReleased: (lease) => {
      if (leaseRegistry.confirmExpiredLeaseEnd(lease.leaseId, 'providerReleased'))
        leaseSessionEnd.forgetClosing(lease.leaseId);
    },
    withinDiagnosticsScope: async (run) => await withDaemonDiagnosticsScope({ logPath }, run),
  });
  rollback.onRollback(() => expiredProviderLeaseReleaser.shutdown());
  const leaseRegistry = new LeaseRegistry({
    maxActiveSimulatorLeases: parseIntegerEnv(env.AGENT_DEVICE_MAX_SIMULATOR_LEASES),
    defaultLeaseTtlMs: parseIntegerEnv(env.AGENT_DEVICE_LEASE_TTL_MS),
    minLeaseTtlMs: parseIntegerEnv(env.AGENT_DEVICE_LEASE_MIN_TTL_MS),
    maxLeaseTtlMs: parseIntegerEnv(env.AGENT_DEVICE_LEASE_MAX_TTL_MS),
    onLeaseExpired: (lease, reason) => {
      if (!leaseRegistry.reserveExpiredLease(lease)) return;
      let finishProvider!: () => void;
      const providerEnd = new Promise<void>((resolve) => {
        finishProvider = resolve;
      });
      let allowRelease!: () => void;
      const sessionsEnd = new Promise<void>((resolve) => {
        allowRelease = resolve;
      });
      void endSessionsForLease(lease.leaseId, reason ?? 'LEASE_EXPIRED', {
        done: providerEnd,
        allowRelease,
      });
      void expiredProviderLeaseReleaser
        .release(lease, sessionsEnd)
        .then(
          (outcome) => {
            if (outcome.status === 'refused' && !outcome.durable)
              leaseRegistry.markExpiredProviderReleaseUnknown(lease.leaseId);
            // A lease can expire after shutdown closed the releaser, and the sweep runs outside any
            // request, so this report goes to the daemon log rather than a request scope.
            const event = leaseReleaseDiagnosticEvent(lease, outcome);
            if (event) {
              void emitDaemonDiagnostic(logPath, event.phase, event.data, event.level).catch(
                () => undefined,
              );
            }
          },
          (error: unknown) => {
            void emitDaemonDiagnostic(logPath, 'provider_lease_release_outcome_failed', {
              leaseId: lease.leaseId,
              error: error instanceof Error ? error.message : String(error),
            }).catch(() => undefined);
          },
        )
        .finally(finishProvider);
    },
    onProviderLeasesChanged: (leases) => expiredProviderLeaseReleaser.recordLiveLeases(leases),
  });
  // The registry only notices an expired lease when something calls it; this sweep ends an
  // abandoned lease (and, through `onLeaseExpired`, its session and claim) without a later request.
  const leaseExpirySweep = setInterval(() => {
    // The sweep runs outside any request, so the releases it starts report into a daemon scope.
    void withDaemonDiagnosticsScope({ logPath }, () => {
      try {
        leaseRegistry.consumeExpiredLeases();
      } catch (error) {
        emitDiagnostic({
          level: 'error',
          phase: 'lease_expiry_sweep_failed',
          data: { error: error instanceof Error ? error.message : String(error) },
        });
      }
    }).catch(() => undefined);
    void leaseSessionEnd.retryPending();
  }, LEASE_EXPIRY_SWEEP_INTERVAL_MS);
  leaseExpirySweep.unref();
  rollback.onRollback(() => clearInterval(leaseExpirySweep));
  const claimRecoveryDisposals = createClaimRecoveryDisposalTracker();
  const dispatchRequest = createRequestHandler({
    host,
    logPath,
    token,
    sessionStore,
    leaseRegistry,
    endSessionsForLease: async (leaseId, reason) =>
      await endSessionsForLease(leaseId, reason ?? 'LEASE_RELEASED'),
    leaseSessionEnd: {
      closingAt: (address) => leaseSessionEnd.closingAt(address),
      settlementFor: (lifetime) => leaseSessionEnd.settlementFor(lifetime),
    },
    appLogAdmissionLedger,
    audioProbeAdmissionLedger,
    perfCaptureAdmissionLedger,
    hostDiagnostics: deps.hostDiagnostics,
    screenRecordingAdmissionLedger,
    daemonPolicy,
    trackDownloadableArtifact,
    // The facts the deps declare at the top level, offered to the router from that one place.
    deviceRuntimeGateway,
    claimRecoveryGateway: deps.claimRecoveryGateway,
    trackClaimRecoveryDisposal: claimRecoveryDisposals.track,
    platformResourceCleanup: deps.platformResourceCleanup,
    leaseLifecycleProvider: deps.leaseLifecycleProvider,
    providerRuntimeIds: deps.providerRuntimeIds,
    pluginInventory: deps.pluginInventory,
    ...deps.requestRouter,
  });

  let stopMetadataLossWatch: () => void = () => {};

  const emitFatalDiagnostic = async (error: unknown): Promise<void> => {
    await withDaemonDiagnosticsScope({ logPath }, () => {
      emitDiagnostic({
        level: 'error',
        phase: 'daemon_fatal',
        data: {
          error: error instanceof Error ? error.message : String(error),
        },
      });
    });
  };

  const shutdownClaimLedger = createDaemonShutdownClaimLedger(env);

  const teardownDaemonSession = async (ref: SessionRef) => {
    const session = sessionStore.resolveCurrent(ref) ?? ref.session;
    const failedSteps: string[] = [];
    try {
      const closed = await teardownDaemonSessionForShutdown({
        ref,
        sessionStore,
        stderr,
        platformCleanup: deps.platformResourceCleanup,
        providerInstanceEnded: () =>
          leaseRegistry.providerInstanceEnded(session.lease?.leaseId ?? ''),
        finalizeApplicationLifecycle: async (sessionToFinalize, runtimeHints) =>
          await finalizeDaemonSessionApplicationLifecycle({
            gateway: deviceRuntimeGateway,
            scope: createRecoveryPlatformScope(),
            session: sessionToFinalize,
            stateDir: baseDir,
            runtimeHints,
          }),
        onFailedSteps: (steps) => {
          failedSteps.push(...steps);
        },
        afterSuccessfulTeardown: async (current) => {
          if (!(await shutdownClaimLedger.releaseClaim(current))) failedSteps.push('device_claim');
        },
      });
      return { closed, failedSteps };
    } finally {
      shutdownClaimLedger.finalize(session);
    }
  };

  // #2833: settles the resources of a session this daemon expires for idleness. Deliberately NOT
  // `teardownDaemonSession`: that one exists for a daemon that is leaving, so it hands a healthy
  // execution host to its successor and deletes the session whether the
  // bounded teardown finished or not. An idle expiry is the opposite situation — the daemon is
  // staying alive, there is no successor, and a session whose resources would not release has to
  // survive so the next pass can retry rather than leave a claim owned by a process that no longer
  // knows what it holds. So: resources, then the platform finalization that stops the execution host
  // and releases its lease, then the claim, cleared last, by the reaper.
  const settleIdleExpiredSession = async (ref: SessionRef): Promise<void> => {
    const session = sessionStore.resolveCurrent(ref) ?? ref.session;
    const sessionName = ref.address;
    const runtimeHints = runtimeHintsClearInput(
      sessionStore.getRuntimeHints(sessionName),
      session.appBundleId,
    );
    await settleExpiredSession({
      appLog: 'run',
      ref,
      sessionStore,
      platformCleanup: deps.platformResourceCleanup,
      providerInstanceEnded: () =>
        leaseRegistry.providerInstanceEnded(session.lease?.leaseId ?? ''),
      finalizeApplication: async () =>
        await finalizeDaemonSessionApplicationLifecycle({
          gateway: deviceRuntimeGateway,
          scope: createRecoveryPlatformScope(),
          session,
          stateDir: baseDir,
          runtimeHints,
          onRuntimeHintsCleared: () => {
            if (sessionStore.resolveCurrent(ref)) sessionStore.clearRuntimeHints(ref);
          },
          // The one caller that must say so: this daemon is staying alive, so there is no shutdown
          // phase a healthy runner could be deferred to. Taking the ordinary-close path stops the
          // runner and releases its lease instead of parking it until process exit.
          daemonLeaving: false,
        }),
    });
    // ADR 0012 R7 binds this teardown too — the healed `.ad` is committed by
    // `SessionStore.finalizeRepairTeardown` — but NOT from in here. That call publishes the script
    // and stamps COMMITTED onto the record it is handed, which makes it part of ENDING the session
    // rather than part of releasing its resources, and a settle that cannot confirm its claim gone
    // holds the session back to retry. The reaper runs it once the expiry is committed to.
  };

  const leaseSessionEnd = createLeaseSessionEnd({
    env,
    sessionStore,
    executionLocks: getLeaseRegistryExecutionLocks(leaseRegistry),
    teardownSession: settleIdleExpiredSession,
    cleanupSessionlessExecutionHost: deps.platformResourceCleanup.cleanupSessionlessExecutionHost,
    withinDiagnosticsScope: async (run) => await withDaemonDiagnosticsScope({ logPath }, run),
    confirmExpiredSessions: (leaseId) =>
      leaseRegistry.confirmExpiredLeaseEnd(leaseId, 'sessionsSettled'),
  });

  const endSessionsForLease = async (
    leaseId: string,
    reason: LeaseEndReason,
    providerEnd?: ExpiryProviderSettlement,
  ): Promise<void> => {
    await leaseSessionEnd.end(leaseId, reason, providerEnd);
    idleReap.noteActivity();
  };

  const sessionIdleExpiry = createSessionIdleExpiry({
    env,
    sessionStore,
    idleExpiryMs: resolveSessionIdleExpiryMs(env),
    executionLocks: getLeaseRegistryExecutionLocks(leaseRegistry),
    settleSession: settleIdleExpiredSession,
    // The same bounded teardown budget every other session teardown gets. It bounds only how long a
    // sweep waits, never the settle itself, so a stuck recorder cannot make a sweep hang but also
    // cannot make an expiry give up on a device that does come free.
    settleBudgetMs: (session) => resolveDaemonSessionTeardownTimeoutMs(session),
    withinDiagnosticsScope: async (run) => await withDaemonDiagnosticsScope({ logPath }, run),
    // An expiry can be the event that makes this daemon fully idle, and no request follows it to
    // arm the process-level reap.
    onSessionExpired: () => {
      idleReap.noteActivity();
    },
  });

  // Reaps this daemon process when it sits fully idle (no open sessions, no
  // in-flight requests, no active recording) past AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS.
  // `close` is defined below but only invoked asynchronously by the timer,
  // well after this closure captures it.
  const inFlightRequests = new Set<ReturnType<DaemonInvokeFn>>();
  // Who owns this process decides what it publishes and which lifecycle request it answers. A host
  // that starts the runtime passes `embedded`; the daemon executable leaves it detached.
  const ownership = options.ownership ?? 'detached';
  const idleReap = createDaemonIdleReap({
    sessionStore,
    getInFlightRequestCount: () => inFlightRequests.size,
    hasRetainedLeases: () => leaseRegistry.hasRetainedLeases(),
    onIdleReap: () => {
      void close();
    },
    env,
    ownership,
  });

  rollback.onRollback(() => {
    idleReap.close();
    sessionIdleExpiry.cancel();
    leaseSessionEnd.cancel();
  });

  // Quiesce is answered before dispatch and never joins `inFlightRequests`, so the
  // count it reads needs no allowance for it. The servers listen and `daemon.json` is published
  // before `close` exists, and a daemon answers `draining` only once it has a drain path to run.
  let startingUp = true;
  const lifecycleAdmission = createDaemonLifecycleAdmission({
    token,
    identity: { pid: daemonIdentity.pid, processStartTime: daemonIdentity.startTime },
    sessionStore,
    leaseRegistry,
    inFlightRequestCount: () => inFlightRequests.size,
    startingUp: () => startingUp,
    drain: () => {
      void close();
    },
    ownership: () => ownership,
  });

  const handleRequest: DaemonInvokeFn = lifecycleAdmission.admit(async (req) => {
    idleReap.cancel();
    const dispatch = runtimeState.run(() => dispatchRequest(req));
    inFlightRequests.add(dispatch);
    try {
      return await dispatch;
    } finally {
      inFlightRequests.delete(dispatch);
      idleReap.noteActivity();
      // One hook covers every way a deadline changes: an `open` has added one, a `close` has removed
      // one, and any other command has just re-stamped the session it ran on. Reading the session set
      // here — after the request's own session stamp landed inside its execution lock — is what keeps
      // the reaper's view of a session's deadline identical to the lock-guarded one.
      sessionIdleExpiry.noteSessionsChanged();
    }
  });

  const publishDaemonInfo = (socketPort: number | undefined, httpPort: number | undefined) => {
    registration.publish({
      socketPort,
      httpPort,
      token,
      version,
      codeOrigin: codeIdentity.origin,
      codeSignature: codeIdentity.codeSignature,
      policyDigest: daemonPolicy?.digest,
      capabilities: DAEMON_CAPABILITIES,
      plugins: deps.pluginInventory,
      ownership,
    });
    if (socketPort) stdout.write(`AGENT_DEVICE_DAEMON_PORT=${socketPort}\n`);
    if (httpPort) stdout.write(`AGENT_DEVICE_DAEMON_HTTP_PORT=${httpPort}\n`);
  };

  const acquisition = await tryAcquireDaemonRegistration(daemonPaths);
  if (acquisition.status !== 'acquired') {
    throw new AppError('COMMAND_FAILED', `Daemon registration ${acquisition.status}.`, {
      reason: DAEMON_REGISTRATION_REASONS.refused.reason,
      status: acquisition.status,
      exitCode: DAEMON_STARTUP_EXIT_CODES[acquisition.status],
    });
  }
  const registration = acquisition.owner;
  rollback.onRollback(async () => {
    await deps.ownerLifecycle.clearDaemonLockConfiguration();
  });
  rollback.onRollback(async () => {
    expiredProviderLeaseReleaser.finishPersistence({ retainRegistration: false });
    await finishDaemonRegistration({
      registration,
      infoPath,
      logPath,
      close: { retainRegistration: false },
    });
  });
  options.startupProgress?.report('lock-acquired');

  rollback.onRollback(() => {
    stopMetadataLossWatch();
  });
  const startupDiagnostics: ResourceDiagnostic[] = [];
  await deps.ownerLifecycle.configureForDaemonLock({
    stateDir: baseDir,
    hasDeviceClaimAuthority: (device) => processOwnsActiveDeviceClaim(device, env),
    onDiagnostic: (diagnostic) => startupDiagnostics.push(diagnostic),
  });
  const legacyMarkerRecovery = await deps.ownerLifecycle.recoverLegacyAppLogMarkers(sessionsDir);
  appLogAdmissionLedger.retainLegacyMarkers(legacyMarkerRecovery.retained);
  for (const markerPath of legacyMarkerRecovery.recovered) {
    startupDiagnostics.push({
      phase: 'app_log_legacy_marker_recovered',
      resourcePath: markerPath,
      data: {},
    });
  }
  for (const retained of legacyMarkerRecovery.retained) {
    startupDiagnostics.push({
      phase: 'app_log_legacy_marker_retained',
      resourcePath: retained.markerPath,
      data: {
        reason: retained.reason,
        ...(retained.message === undefined ? {} : { message: retained.message }),
      },
    });
  }
  await recoverAppLogResourcesAfterDaemonLock({
    sessionsDir,
    gateway: deviceRuntimeGateway,
    scope: createRecoveryPlatformScope(),
    onDiagnostic: (diagnostic) => startupDiagnostics.push(diagnostic),
  });
  // Only the registered daemon may read the state directory's lease records and act on them. Loading and
  // adoption run before the first await, so their report reaches this startup's diagnostics.
  void withDaemonDiagnosticsScope({ logPath }, async () => {
    await expiredProviderLeaseReleaser.recoverInherited((diagnostic) =>
      startupDiagnostics.push(diagnostic),
    );
  }).catch((error) => {
    // Startup has no request scope, so the failure goes to the daemon log directly.
    void emitDaemonDiagnostic(logPath, 'provider_lease_startup_recovery_failed', {
      error: error instanceof Error ? error.message : String(error),
    }).catch(() => undefined);
  });
  await reapOwnedProcessRecordsAtStartup(deps.ownedProcessRecords, {
    openWebSessionNames: openWebSessionNames(sessionStore),
    purposes: ['simctl-screen-recording'],
    termTimeoutMs: DAEMON_RECORDING_REAP_TERM_TIMEOUT_MS,
  });
  await deps.cleanupManagedWebOrphans({
    stateDir: baseDir,
    openWebSessionNames: openWebSessionNames(sessionStore),
    ownedProcessRecords: deps.ownedProcessRecords,
  });
  // Marker-gated lifecycle recovery owns test-IME orphan repair. Its implementation remains
  // lazy until the marker exists, so a normal daemon startup does not load or probe adb.
  void applicationLifecycle.recoverStartupResources({ stateDir: baseDir }).catch((error) => {
    void emitDaemonDiagnostic(logPath, 'daemon_lifecycle_startup_recovery_failed', {
      error: error instanceof Error ? error.message : String(error),
    }).catch(() => undefined);
  });
  options.startupProgress?.report('recovery-finished');
  const { openDaemonServers, reconcileDeviceClaimsForDaemonStartup } =
    await import('./server-startup.ts');
  const { servers, socketPort, httpPort } = await openDaemonServers(
    daemonServerMode,
    {
      handleRequest,
      leaseRegistry,
      endSessionsForLease: async (leaseId) => await endSessionsForLease(leaseId, 'LEASE_RELEASED'),
      token,
      retainArtifacts,
      env,
      cwd: host.cwd,
      // A `/rpc` flow can reject after its own catches failed to answer, leaving this server's
      // refusal as the only record the failure gets. It has no request scope — that opens later,
      // inside the handler — so it reports through the pair every other out-of-request daemon
      // event uses: a diagnostic scoped to the daemon log, and the runtime's error stream.
      onUnownedRequestFailure: (failure) => {
        // The record goes first: an injected stream that throws on write must not cost `daemon.log`
        // the event. The throw itself reaches the server's guard, which is the answer's owner.
        // `.catch` because a detached diagnostic has nowhere to report its own failure — the same
        // shape as the metadata-loss watch above.
        void emitDaemonDiagnostic(logPath, 'daemon_rpc_request_flow_failed', {
          code: failure.code,
          message: failure.message,
        }).catch(() => {});
        stderr.write(`Daemon error: ${failure.message}\n`);
      },
      // #1801: the same record `DaemonError.logPath` names, addressed by its
      // locator so a remote caller can fetch what it cannot read by path.
      resolveRequestDiagnosticsPath: daemonPolicy?.requiredLeaseBackend
        ? undefined
        : (ref, directory) =>
            resolveSessionRequestLogPath(
              sessionStore.resolveSessionDir(ref.session),
              ref.requestId,
              directory,
            ),
    },
    rollback,
  );
  options.startupProgress?.report('listening');
  publishDaemonInfo(socketPort, httpPort);
  options.startupProgress?.report('registered');
  options.startupProgress?.close();
  await flushDaemonStartupDiagnostics(logPath, startupDiagnostics);
  await reportPluginStartupFailures(logPath, deps.pluginInventory);
  // After publication: publishDaemonInfo truncates daemon.log, so anything
  // written before it is lost — including reconciliation diagnostics.
  await reconcileDeviceClaimsForDaemonStartup(
    logPath,
    createOwnerScopedDeviceClaimReconciler({
      scope: createRecoveryPlatformScope(),
      composeGateway: deps.claimRecoveryGateway,
      trackDisposal: claimRecoveryDisposals.track,
    }),
    baseDir,
    env,
  );
  // Arms the initial idle-reap timer: a daemon that starts and never
  // receives a request must still be able to reap itself.
  idleReap.noteActivity();
  // The #2833 deadline needs no equivalent arm: the store is empty until a request puts a session
  // in it, and that request's own completion re-arms the reaper.

  // Spawn the PNG worker ahead of the first screenshot request so its
  // cold-start cost is not paid on a user-visible call. Best effort: when it
  // cannot start or later stops, PNG processing falls back to the in-process sync path and the
  // daemon log records why, once, outside any request.
  const releasePngWorker = retainPngWorker((reason) => {
    void emitDaemonDiagnostic(logPath, 'png_worker_unavailable', {
      reason: reason.kind,
      detail: reason.detail,
    }).catch(() => {});
  });

  let abandonedRequests = 0;
  let platformOwners: ShutdownReport['platformOwners'] = 'pending';
  const hasUnfinishedWork = () => abandonedRequests > 0 || platformOwners !== 'closed';
  let shutdownOutcome: Parameters<DaemonRegistrationOwner['finish']>[0];
  const drainInFlightRequests = async (): Promise<ShutdownReport['requests']> => {
    const total = inFlightRequests.size;
    if (total === 0) return { drained: 0, abandoned: 0 };
    cancelAllRequests();
    const outcome = await settleWithin(
      () => Promise.allSettled(inFlightRequests).then(() => 'drained' as const),
      requestDrainTimeoutMs,
    );
    abandonedRequests = outcome.kind === 'settled' ? 0 : inFlightRequests.size;
    if (abandonedRequests > 0) {
      await emitDaemonDiagnostic(logPath, 'daemon_shutdown_requests_abandoned', {
        abandoned: abandonedRequests,
        budgetMs: requestDrainTimeoutMs,
      });
    }
    return { drained: total - abandonedRequests, abandoned: abandonedRequests };
  };

  const closeSteps = async (closeOptions: { cause?: unknown }): Promise<ShutdownReport> => {
    lifecycleAdmission.close();
    idleReap.close();
    sessionIdleExpiry.cancel();
    leaseSessionEnd.cancel();
    clearInterval(leaseExpirySweep);
    stopMetadataLossWatch();
    // Cancellation and the listener close run together: a connection held by a request that ignores
    // cancellation is force-closed at the same budget the drain gives it.
    const serversClosed = closeDaemonServers(servers, requestDrainTimeoutMs);
    if (closeOptions.cause) await emitFatalDiagnostic(closeOptions.cause);
    const requests = await drainInFlightRequests();
    await serversClosed;
    await leaseSessionEnd.drain();
    // Hand healthy runners off before durable session teardown. The lifecycle gateway later
    // terminates only still-owned generations once all resources have finalized.
    //
    // The scope is what makes this step observable: a SIGTERM shutdown has no request, and therefore
    // no diagnostics scope, so `emitDiagnostic` would drop every detach reason. Daemon debug level is
    // forced on here because the declines are the point of the record — a handoff that silently
    // skipped is indistinguishable from a rebuild (#2681).
    let handedOffRunners: readonly string[] = [];
    try {
      await withDaemonDiagnosticsScope({ logPath }, async () => {
        handedOffRunners = await applicationLifecycle.detachForDaemonShutdown();
      });
    } catch {}
    expiredProviderLeaseReleaser.beginShutdown();
    // Session teardown, lease finalization and the release drain run outside any request, so they
    // share one daemon scope; without it every claim, lease and drain diagnostic here is dropped.
    const { sessions, providerReleaseDrain, leaseCleanupFailures } =
      await withDaemonDiagnosticsScope({ logPath }, async () => {
        const tornDown = await teardownDaemonSessions(sessionStore, teardownDaemonSession);
        const leaseFinalization = await finalizeDaemonLeases({
          leaseRegistry,
          expiredProviderLeaseReleaser,
          timeoutMs: DAEMON_LEASE_RELEASE_TIMEOUT_MS,
        });
        await leaseSessionEnd.finishShutdown(
          tornDown.failedLeases,
          DAEMON_LEASE_RELEASE_TIMEOUT_MS,
        );
        try {
          await deps.ownerLifecycle.resetAndroidSnapshotHelper();
        } catch (error) {
          emitDiagnostic({
            level: 'warn',
            phase: 'daemon_shutdown_android_snapshot_helper_cleanup_failed',
            data: { error: error instanceof Error ? error.message : String(error) },
          });
        }
        const drain = await expiredProviderLeaseReleaser.drain(
          DAEMON_PROVIDER_RELEASE_DRAIN_TIMEOUT_MS,
        );
        emitDiagnostic({
          level: drain.pending.length === 0 ? 'info' : 'warn',
          phase: 'daemon_shutdown_provider_release_drain',
          data: {
            releasedLeaseIds: drain.released.map((lease) => lease.leaseId),
            pendingLeaseIds: drain.pending.map((lease) => lease.leaseId),
            // The drain only sees work it still holds, so the refusals the finalizer was given are
            // reported here as well: they are leases this daemon will not end, and this is the
            // shutdown's one summary.
            refusedLeaseIds: [...leaseFinalization.refused],
            releasedDeviceKeys: shutdownClaimLedger.claims.released.map((claim) => claim.deviceKey),
            orphanedDeviceKeys: shutdownClaimLedger.claims.orphaned.map((claim) => claim.deviceKey),
          },
        });
        const failures = Array.from(tornDown.failedLeases, ([leaseId, failedSteps]) => ({
          leaseId,
          failedSteps,
        }));
        return {
          sessions: tornDown.sessions,
          providerReleaseDrain: drain,
          leaseCleanupFailures: failures,
        };
      });
    expiredProviderLeaseReleaser.shutdown();
    let gatewayShutdownFailed = false;
    const ownerClose = await settleWithin(
      () =>
        withDaemonDiagnosticsScope({ logPath }, async () => {
          await Promise.resolve()
            .then(async () => await deviceRuntimeGateway.shutdown())
            .catch(async (error: unknown) => {
              gatewayShutdownFailed = true;
              await emitDaemonDiagnostic(logPath, 'daemon_shutdown_platform_owner_failed', {
                error: normalizeError(error),
              });
            });
          await claimRecoveryDisposals.drain();
        }),
      options.shutdownBudgets?.ownerMs ?? DAEMON_PLATFORM_OWNER_SHUTDOWN_TIMEOUT_MS,
    );
    platformOwners =
      ownerClose.kind === 'deadline' ? 'pending' : gatewayShutdownFailed ? 'failed' : 'closed';
    const plugins = await pluginClose.close();
    for (const failure of plugins.failed) {
      await emitDaemonDiagnostic(logPath, 'provider_plugin_cleanup_failed', {
        provider: failure.provider,
        backend: failure.backend,
        source: failure.source,
        [failure.step]: failure.error,
      });
    }
    const stoppedRunners = await applicationLifecycle.finalizeDaemonShutdown();
    const unknownLeaseIds = new Set(providerReleaseDrain.unknown.map((lease) => lease.leaseId));
    const cleanupFailures = leaseCleanupFailures.length ? { leaseCleanupFailures } : {};
    const report: ShutdownReport = {
      ...cleanupFailures,
      providerReleases: {
        completed: providerReleaseDrain.released.map((lease) => lease.leaseId),
        pending: providerReleaseDrain.pending
          .filter((lease) => !unknownLeaseIds.has(lease.leaseId))
          .map((lease) => lease.leaseId),
        unknown: [...unknownLeaseIds],
      },
      requests,
      platformOwners,
      runners: { stopped: [...stoppedRunners], handedOff: [...handedOffRunners] },
      sessions,
      plugins,
    };
    shutdownOutcome = {
      ...cleanupFailures,
      providerReleases: providerReleaseDrain,
      claims: shutdownClaimLedger.claims,
    };
    return report;
  };

  const closeOnHost = async (closeOptions: { cause?: unknown }): Promise<ShutdownReport> => {
    let report: ShutdownReport | undefined;
    try {
      report = await closeSteps(closeOptions);
      return report;
    } finally {
      await Promise.allSettled([
        settleWithin(async () => await releasePngWorker(), DAEMON_PNG_WORKER_TERMINATE_TIMEOUT_MS),
        Promise.resolve().then(() => pluginClose.close()),
      ]);
      const retainRegistration = hasUnfinishedWork();
      await Promise.allSettled([
        withDaemonDiagnosticsScope({ logPath }, async () => {
          expiredProviderLeaseReleaser.finishPersistence({ retainRegistration });
        }),
      ]);
      await Promise.allSettled([
        finishDaemonRegistration({
          registration,
          infoPath,
          logPath,
          outcome: shutdownOutcome,
          close: {
            retainRegistration,
          },
        }),
      ]);
      if (!retainRegistration) {
        try {
          await deps.ownerLifecycle.clearDaemonLockConfiguration();
        } catch {}
        runtimeState.dispose();
      }
    }
  };

  // Idle reap, external callers and the executable's signal handlers all close through here, and
  // none of them runs inside the startup scope, so the close re-enters it.
  let closing: Promise<ShutdownReport> | undefined;
  let settleClosed: { resolve(report: ShutdownReport): void; reject(error: unknown): void };
  const closed = new Promise<ShutdownReport>((resolve, reject) => {
    settleClosed = { resolve, reject };
  });
  // A close nobody awaits (an idle reap) still reports through `closed`, which must not become an
  // unhandled rejection when no caller observes it.
  closed.catch(() => {});
  const close = (closeOptions: { cause?: unknown } = {}): Promise<ShutdownReport> => {
    if (!closing) {
      closing = runtimeState.run(() =>
        withCommandHost(
          { host, requestEnv: undefined },
          async () => await closeOnHost(closeOptions),
        ),
      );
      closing.then(settleClosed.resolve, settleClosed.reject);
    }
    return closing;
  };

  // Armed once `close` exists: the watch calls it.
  // A detached daemon without its registration is one no new client can find, and a successor settles
  // the device claims it held, so it leaves. An embedded runtime still serves its host.
  stopMetadataLossWatch = armDaemonMetadataLossWatch(
    baseDir,
    infoPath,
    logPath,
    daemonIdentity,
    () => {
      if (ownership === 'detached') void close();
    },
  );

  startingUp = false;

  return {
    httpPort,
    close,
    closed,
    run: runtimeState.run,
    socketPort,
    token,
    identity: Object.freeze({ ...daemonIdentity }),
  };
}
