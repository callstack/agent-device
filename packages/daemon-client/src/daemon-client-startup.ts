import fs from 'node:fs';
import { AppError, normalizeError, type NormalizedError } from '@agent-device/kernel/errors';
import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import { inspectProcessLock, type ProcessLockInspection } from '@agent-device/host-kit/file';
import {
  classifyOwnerLiveness,
  classifyProcessIdentityReadFailure,
  hostPlatform,
  isProcessAlive,
  isProcessIdentityReadRefusal,
  readProcessIdentityFacts,
  judgeProcessIdentity,
  type ProcessIdentityReadUnavailable,
} from '@agent-device/host-kit/process';
import { sleep } from '@agent-device/host-kit/retry';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  DAEMON_TEARDOWN_GRACE_MS,
  isAgentDeviceDaemonProcess,
} from '@agent-device/daemon-contracts/daemon-process';
import { escapeTerminalText } from '@agent-device/kernel/redaction';
import { type ExecDetachedExit } from '@agent-device/host-kit/command';
import {
  DAEMON_STARTUP_EXIT_CODES,
  recoverAbandonedDaemonRegistration,
  type DaemonRetirementResult,
  launchDaemonProcess,
  stopAndRetireDaemon,
  type DaemonStartupLaunch,
} from '@agent-device/daemon-contracts/daemon-registration-owner';
import {
  parseDaemonStartupProgressMessage,
  type DaemonStartupPhase,
} from '@agent-device/daemon-contracts/daemon-startup-phases';
import {
  serverModeAnswersTransport,
  type DaemonPaths,
  type DaemonTransportPreference,
} from '@agent-device/daemon-contracts/daemon-resolution';
import { resolveDaemonLaunchSpec, resolveDaemonTakeover } from './daemon-launch-spec.ts';
import {
  readRegisteredDaemon,
  type DaemonTakeoverDecision,
  type LocalDaemonObservation,
  type DaemonObservationSettings,
  type DaemonObservationOptions,
  observedDaemonIdentityOf,
  formatDaemonTakeoverNotice,
  readDaemonInfo,
  type DaemonInfo,
} from './daemon-client-metadata.ts';
import {
  isDaemonTransportUnavailableError,
  probeDaemonReachability,
} from './daemon-client-transport.ts';
import type { DaemonProbeVerdict, LoopbackConnectDenial } from './daemon-client-loopback-probe.ts';
import {
  describeProcessIdentityReadUnavailable,
  resolveDaemonLoopbackDeniedHint,
  resolveProcessIdentityReadAction,
  DAEMON_UNAVAILABLE_REASONS,
  daemonContendedError,
  daemonIncompatibleError,
  daemonServerModeServesNoClientTransportError,
  daemonTakeoverRetirementError,
  daemonStopCommand,
  daemonConnectDeniedError,
  daemonRegistrationUnprovenError,
  getDaemonMetadataState,
  resolveDaemonStartupHint,
} from './daemon-lifecycle-errors.ts';
import type {
  DaemonClientSettings,
  DaemonTakeoverNotice,
  EnsuredDaemon,
} from './daemon-client-lifecycle.ts';

type DaemonStartupWaitResult =
  | { kind: 'ready'; daemon: EnsuredDaemon }
  | { kind: 'early_exit'; exit: ExecDetachedExit }
  | { kind: 'unproven'; error: AppError; identityUnavailable?: ProcessIdentityReadUnavailable }
  | { kind: 'retry' }
  | { kind: 'exit_unobserved' }
  | { kind: 'stalled' }
  | { kind: 'ceiling' };

type StartupPhaseObservation = {
  spawnedAtMs: number;
  /** Receipt time of each phase on this launcher's clock, keeping the first receipt per phase. */
  receipts: Partial<Record<DaemonStartupPhase, number>>;
};

/** The ceiling on one local daemon startup; `AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS` overrides it. */
const DAEMON_STARTUP_CEILING_MS = 120_000;
/** Silence this long ends the wait early; an env ceiling below it makes the ceiling the stop. */
const DAEMON_STARTUP_STALL_WINDOW_MS = 60_000;
const MINIMUM_DAEMON_TAKEOVER_BUDGET_MS = 5_000;

const DAEMON_STARTUP_TIMEOUT_ENV = 'AGENT_DEVICE_DAEMON_STARTUP_TIMEOUT_MS';

type DaemonStartupFailureReason =
  | typeof DAEMON_UNAVAILABLE_REASONS.startupExited.reason
  | typeof DAEMON_UNAVAILABLE_REASONS.startupListenDenied.reason
  | typeof DAEMON_UNAVAILABLE_REASONS.startupStalled.reason
  | typeof DAEMON_UNAVAILABLE_REASONS.startupCeiling.reason
  | typeof DAEMON_UNAVAILABLE_REASONS.startupIdentityUnavailable.reason;

export function resolveDaemonStartupTimeoutMs(env: Readonly<EnvMap>): number {
  const raw = env[DAEMON_STARTUP_TIMEOUT_ENV]?.trim();
  if (raw === undefined || raw === '') return DAEMON_STARTUP_CEILING_MS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new AppError(
      'INVALID_ARGS',
      `${DAEMON_STARTUP_TIMEOUT_ENV} must be a positive integer number of milliseconds`,
      { value: raw },
    );
  }
  return parsed;
}

const LIVE_DAEMON_PROBE_RETRIES = 3;
const LIVE_DAEMON_PROBE_RETRY_DELAY_MS = 200;
const DAEMON_STARTUP_ATTEMPTS = 2;
const DAEMON_STARTUP_LOG_TAIL_BYTES = 64_000;

/** Judges the registered daemon against this client, changing nothing. */
export async function observeLocalDaemon(
  settings: DaemonObservationSettings,
  options: DaemonObservationOptions = {},
): Promise<LocalDaemonObservation | null> {
  const { deadline } = options;
  const existing = await readRegisteredDaemon(settings.paths);
  if (!existing) return null;
  if (options.waitForLiveStartup && (await isAwaitingDaemonStartup(existing, deadline)))
    return null;

  const decision = await resolveDaemonTakeover(existing, {
    onClientTransport: () => probeReusableDaemon(existing, settings.transportPreference, deadline),
    onAnyAdvertisedTransport: () => probeReusableDaemon(existing, 'auto', deadline),
    refusedByHost: () => readRefusedAdvertisedConnect(existing),
  });
  return { info: existing, decision: await refineReplacement(existing, decision, options) };
}

/**
 * Whether the host refuses this client's connects to the registered daemon's advertised ports — the
 * guard a retirement takes out before it acts. One bare connect per advertised port, so it adds no
 * health request and no wait step to a takeover. Loaded here, never at module scope: the CLI's eager
 * closure must not pay for a verdict only a probe reads.
 */
async function readRefusedAdvertisedConnect(
  info: DaemonInfo,
): Promise<LoopbackConnectDenial | undefined> {
  const { readAdvertisedConnectDenial } = await import('./daemon-client-loopback-probe.ts');
  return await readAdvertisedConnectDenial({
    port: info.port,
    httpPort: info.httpPort,
    remote: Boolean(info.baseUrl),
  });
}

async function refineReplacement(
  info: DaemonInfo,
  decision: DaemonTakeoverDecision,
  options: { deadline?: number; refineUnreachable?: boolean },
): Promise<DaemonTakeoverDecision> {
  if (!options.refineUnreachable || decision.kind !== 'replace') return decision;
  if (!isProcessAlive(info.pid)) return { ...decision, cause: 'unreachable' };
  if (decision.cause === 'unreachable') {
    // The ladder probed the advertised endpoints before it answered `replace`. It is asked again
    // here, so a refusal observed at this point still withholds the death verdict, and a live pid
    // that answers now is judged a transport mismatch rather than a dead daemon.
    const probe = await probeReusableDaemon(info, 'auto', options.deadline);
    if (probe.denial) return { kind: 'connectDenied', denial: probe.denial };
    if (probe.reachable) return { ...decision, cause: 'transport' };
  }
  return decision;
}

/**
 * Refuses a server-mode and transport pair no daemon can satisfy, and so before this client starts,
 * retires or quiesces one. The pair is judged on its own: it says nothing about a daemon already
 * registered, which is why a client that can reach one reuses it, and why this is asked only where a
 * daemon would be changed.
 */
export function assertServerModeAnswersClientTransport(
  settings: Pick<DaemonClientSettings, 'serverMode' | 'transportPreference'>,
): void {
  if (!serverModeAnswersTransport(settings.serverMode, settings.transportPreference))
    throw daemonServerModeServesNoClientTransportError(settings);
}

export async function readReusableLocalDaemon(
  settings: DaemonClientSettings,
  options: { deadline?: number; waitForLiveStartup?: boolean } = {},
): Promise<DaemonInfo | null> {
  const { deadline } = options;
  const observed = await observeLocalDaemon(settings, options);
  if (!observed) return null;
  const { info: existing, decision } = observed;
  if (decision.kind === 'reuse') {
    if (settings.proxyStartupDeadline === undefined) return existing;
    return verifyProxyDaemonLifetime(existing, settings, deadline);
  }
  // Ordered before the contended and newer-daemon refusals: a connect the host refused is about this
  // client's sandbox, and neither re-judging the race nor replacing what it cannot see is the answer.
  if (decision.kind === 'connectDenied')
    throw daemonConnectDeniedError({
      info: existing,
      denial: decision.denial,
      env: settings.host.env,
      stateDir: settings.paths.baseDir,
    });
  // Ordered before the newer-daemon refusal on purpose: a client that may not retire a contender
  // reports the race and lets `ensureDaemon` judge the winner again, where that refusal belongs.
  if (!settings.retireIncompatibleContender) throw daemonContendedError();
  if (decision.kind === 'refuseNewer') {
    throw await newerDaemonRefusedError(existing, decision, settings.paths.baseDir);
  }
  if (remainingStartupBudget(deadline) < MINIMUM_DAEMON_TAKEOVER_BUDGET_MS) return null;
  // Asked here, and nowhere earlier: a daemon this client can reach was returned above, and a daemon
  // it may not retire was refused above. This is the first point a takeover would end the registered
  // daemon, and a configuration that cannot produce a usable one is not a reason to end it.
  assertServerModeAnswersClientTransport(settings);
  const notice = {
    stateDir: settings.paths.baseDir,
    previous: { pid: existing.pid, ...(existing.version ? { version: existing.version } : {}) },
    reason: decision.reason,
  };
  if (settings.onTakeover) settings.onTakeover(notice);
  else emitDaemonTakeoverNotice(notice);
  await retireDaemonForTakeover(
    existing,
    settings.paths,
    'graceful',
    remainingStartupBudget(deadline),
  );
  return null;
}

/**
 * The Darwin grant's gate: the one validated observation — a live non-zombie state, the matching
 * birth, the daemon's own command. Undefined confirms it; otherwise the registration's unproven
 * error, and any refusal the observation met rides along as typed evidence.
 */
function darwinObservationUnproven(
  paths: DaemonPaths,
  pid: number,
  startTime: string | undefined,
): AppError | undefined {
  let refusal: ProcessIdentityReadUnavailable | undefined;
  const confirmed = isAgentDeviceDaemonProcess(pid, startTime, (failure) => {
    refusal = classifyProcessIdentityReadFailure(failure);
  });
  if (confirmed) return undefined;
  const error = daemonRegistrationUnprovenError(paths);
  if (refusal !== undefined) error.details = { ...error.details, identityUnavailable: refusal };
  return error;
}

async function verifyProxyDaemonLifetime(
  existing: DaemonInfo,
  settings: DaemonClientSettings,
  deadline: number | undefined,
): Promise<DaemonInfo | null> {
  const owner = observedDaemonIdentityOf(existing);
  if (!owner.startTime?.trim()) throw daemonRegistrationUnprovenError(settings.paths);
  const verdict = isProcessAlive(owner.pid)
    ? judgeProcessIdentity(
        { startTime: owner.startTime },
        await readProcessIdentityFacts(owner.pid, {
          timeoutMs: remainingStartupBudget(deadline),
        }),
      )
    : 'exited';
  if (verdict === 'ours') {
    // On Darwin only the strict observation proves ownership; every other platform keeps its base grant.
    if (hostPlatform() !== 'darwin') return existing;
    const unproven = darwinObservationUnproven(settings.paths, owner.pid, owner.startTime);
    if (!unproven) return existing;
    throw unproven;
  }
  if (verdict === 'unverified') throw daemonRegistrationUnprovenError(settings.paths);
  // A different listener can answer the old port. Retire only the proven abandoned lifetime.
  const retired = await recoverAbandonedDaemonRegistration({
    paths: settings.paths,
    observed: owner,
    lockTimeoutMs: Math.min(1000, remainingStartupBudget(deadline)),
  });
  if (retired.status === 'retained')
    throw daemonTakeoverRetirementError(retired, existing, settings.paths);
  return null;
}

async function isAwaitingDaemonStartup(
  info: DaemonInfo,
  deadline: number | undefined,
): Promise<boolean> {
  if (!isProcessAlive(info.pid)) return false;
  const probe = await probeReusableDaemonOnce(info, 'auto', deadline);
  // A denied probe says nothing about the daemon, so it is not "still starting": the caller has to
  // reach the takeover's connectDenied answer instead.
  return !probe.reachable && !probe.denial;
}

export async function stopDaemonForTakeover(
  existing: DaemonInfo,
  paths: DaemonPaths,
  mode: 'graceful' | 'force' = 'graceful',
  budgetMs = Number.POSITIVE_INFINITY,
): Promise<DaemonRetirementResult> {
  return await stopAndRetireDaemon({
    paths: paths,
    observed: observedDaemonIdentityOf(existing),
    mode,
    termTimeoutMs: Math.min(DAEMON_TEARDOWN_GRACE_MS, budgetMs),
  });
}

export async function retireDaemonForTakeover(
  existing: DaemonInfo,
  paths: DaemonPaths,
  mode: 'graceful' | 'force' = 'graceful',
  budgetMs?: number,
): Promise<void> {
  const retirement = await stopDaemonForTakeover(existing, paths, mode, budgetMs);
  if (retirement.status === 'retained')
    throw daemonTakeoverRetirementError(retirement, existing, paths);
}

/**
 * A live pid is probed again before being judged unreachable; liveness is signal 0, not `ps`. A probe
 * the host refused is returned at once: the refusal comes from this client's own sandbox, so waiting
 * cannot turn it into an answer.
 */
async function probeReusableDaemon(
  info: DaemonInfo,
  preference: DaemonTransportPreference,
  deadline?: number,
): Promise<DaemonProbeVerdict> {
  const first = await probeReusableDaemonOnce(info, preference, deadline);
  if (first.reachable || first.denial) return first;
  for (let retry = 1; retry <= LIVE_DAEMON_PROBE_RETRIES; retry += 1) {
    if (!isProcessAlive(info.pid) || (deadline !== undefined && Date.now() >= deadline))
      return first;
    await sleep(Math.min(LIVE_DAEMON_PROBE_RETRY_DELAY_MS, remainingStartupBudget(deadline)));
    const again = await probeReusableDaemonOnce(info, preference, deadline);
    if (again.reachable) {
      emitDiagnostic({
        level: 'warn',
        phase: 'daemon_probe_recovered',
        data: { pid: info.pid, retry },
      });
      return again;
    }
    if (again.denial) return again;
  }
  return first;
}

/**
 * ADR 0029: a caller that names a daemon policy must not silently use a daemon that enforces a
 * different one (or none). A caller that names no policy uses whatever the daemon enforces.
 */
export async function assertDaemonPolicyMatches(
  existing: DaemonInfo,
  stateDir: string,
  host: HostEnvironment,
): Promise<void> {
  const { env } = host;
  if (!env.AGENT_DEVICE_DAEMON_POLICY?.trim()) return;
  const { loadDaemonPolicy } = await import('@agent-device/daemon-contracts/daemon-policy-file');
  const expected = loadDaemonPolicy(env, host.cwd)?.digest;
  if (expected === existing.policyDigest) return;
  throw new AppError(
    'COMMAND_FAILED',
    'The running daemon does not enforce the daemon policy named by AGENT_DEVICE_DAEMON_POLICY.',
    {
      reason: DAEMON_UNAVAILABLE_REASONS.policyMismatch.reason,
      expectedPolicyDigest: expected,
      daemonPolicyDigest: existing.policyDigest ?? null,
      hint: `Stop the running daemon (${daemonStopCommand(stateDir)}), then retry so a daemon starts with this policy.`,
    },
  );
}

async function probeReusableDaemonOnce(
  info: DaemonInfo,
  preference: DaemonTransportPreference,
  deadline?: number,
): Promise<DaemonProbeVerdict> {
  try {
    return await probeDaemonReachability(info, preference, remainingStartupBudget(deadline));
  } catch (error) {
    if (isDaemonTransportUnavailableError(error)) return { reachable: false };
    throw error;
  }
}

async function newerDaemonRefusedError(
  info: DaemonInfo,
  decision: Extract<DaemonTakeoverDecision, { kind: 'refuseNewer' }>,
  stateDir: string,
): Promise<AppError> {
  const { daemonVersion, clientVersion } = decision;
  // The canonical details of the reason (both identities, the state directory); the managed route keeps
  // its own message and hint.
  const canonical = await daemonIncompatibleError({ info, mismatch: 'newer', stateDir });
  return new AppError(
    'COMMAND_FAILED',
    `Daemon (pid ${info.pid}, v${daemonVersion}) is newer than this client (v${clientVersion}); refusing to replace it.`,
    {
      ...canonical.details,
      daemonPid: info.pid,
      daemonVersion,
      clientVersion,
      hint: `Use the agent-device v${daemonVersion} CLI that started it, or stop it deliberately: ${daemonStopCommand(stateDir)}`,
    },
  );
}

/** The notice for a caller that passed no `onTakeover`, escaped like every terminal write. */
function emitDaemonTakeoverNotice(notice: DaemonTakeoverNotice): void {
  try {
    process.stderr.write(escapeTerminalText(formatDaemonTakeoverNotice(notice)));
  } catch {}
}

type FailedDaemonStartup = {
  cleanup?: DaemonRetirementResult;
  startError?: string;
  startupError?: NormalizedError;
  daemonProcess?: ExecDetachedExit | { pid: number };
  retry: boolean;
  reason?: DaemonStartupFailureReason;
  phases?: StartupPhaseObservation;
  /** The unavailable read that keeps this launch's daemon unproven. */
  identityUnavailable?: ProcessIdentityReadUnavailable;
};

/**
 * Starts a local daemon. A cold launch holds this host's plugin-sync lock through readiness, so it
 * waits for an automatic plugin sync in any process instead of composing a half-made plugin set.
 */
export async function startLocalDaemon(settings: DaemonClientSettings): Promise<EnsuredDaemon> {
  const { withPluginLaunchLock } = await import('@agent-device/plugins/plugin-sync');
  return await withPluginLaunchLock(settings.host.env, () => launchLocalDaemon(settings));
}

async function launchLocalDaemon(settings: DaemonClientSettings): Promise<EnsuredDaemon> {
  // Asked before the first launch: a daemon whose server mode opens no listener this client will call
  // can never be observed as ready over the endpoint it needs, so this client would retire it and
  // report an unavailable endpoint on every later call. Naming a mode that cannot answer the client's
  // own transport is a configuration to fix, not a daemon to start and take away again.
  assertServerModeAnswersClientTransport(settings);
  const startupTimeoutMs = resolveDaemonStartupTimeoutMs(settings.host.env);
  const deadline = settings.proxyStartupDeadline ?? Date.now() + startupTimeoutMs;
  const cleanupResults: DaemonRetirementResult[] = [];
  let failure: FailedDaemonStartup | undefined;
  let attempts = 0;
  while (attempts < DAEMON_STARTUP_ATTEMPTS && Date.now() < deadline) {
    attempts += 1;
    const result = await attemptLocalDaemonStartup(settings, deadline);
    if ('daemon' in result) return result.daemon;
    failure = result;
    if (result.cleanup) cleanupResults.push(result.cleanup);
    if (!result.retry) break;
    await sleep(Math.min(150, Math.max(0, deadline - Date.now())));
  }
  const {
    startError,
    startupError,
    daemonProcess,
    reason,
    phases,
    identityUnavailable,
  }: Partial<FailedDaemonStartup> = failure ?? {};
  // The attempt already decided the reason; only a startup that never attempted falls back here.
  const failureReason: DaemonStartupFailureReason =
    reason ??
    (attempts === 0
      ? DAEMON_UNAVAILABLE_REASONS.startupCeiling.reason
      : DAEMON_UNAVAILABLE_REASONS.startupExited.reason);
  const state = getDaemonMetadataState(settings.paths);
  const daemonLogTail = readRecentLogTail(settings.paths.logPath);
  throw new AppError('COMMAND_FAILED', 'Failed to start daemon', {
    kind: 'daemon_startup_failed',
    reason: failureReason,
    stateDir: settings.paths.baseDir,
    infoPath: settings.paths.infoPath,
    lockPath: settings.paths.lockPath,
    logPath: settings.paths.logPath,
    startupTimeoutMs,
    startupAttempts: attempts,
    cleanupResults,
    startError,
    startupError,
    daemonProcess,
    ...(identityUnavailable ? { identityUnavailable } : {}),
    ...(phases ? { phases: describeStartupPhaseTimings(phases) } : {}),
    ...(daemonLogTail ? { daemonLogTail } : {}),
    metadataState: state,
    hint: resolveStartupFailureHint(
      failureReason,
      startupTimeoutMs,
      settings.host.env,
      () => resolveDaemonStartupHint(state, settings.paths),
      identityUnavailable,
    ),
  });
}

function resolveStartupFailureHint(
  reason: DaemonStartupFailureReason,
  ceilingMs: number,
  env: Readonly<EnvMap>,
  exitedHint: () => string,
  identityUnavailable?: ProcessIdentityReadUnavailable,
): string {
  switch (reason) {
    case DAEMON_UNAVAILABLE_REASONS.startupListenDenied.reason:
      return resolveDaemonLoopbackDeniedHint(env);
    case DAEMON_UNAVAILABLE_REASONS.startupStalled.reason:
    case DAEMON_UNAVAILABLE_REASONS.startupCeiling.reason:
      return resolveStartupProgressHint(reason, ceilingMs);
    case DAEMON_UNAVAILABLE_REASONS.startupIdentityUnavailable.reason:
      return resolveStartupIdentityRefusalHint(identityUnavailable!);
    case DAEMON_UNAVAILABLE_REASONS.startupExited.reason:
      return exitedHint();
  }
}

function resolveStartupIdentityRefusalHint(unavailable: ProcessIdentityReadUnavailable): string {
  const refusal = describeProcessIdentityReadUnavailable(unavailable);
  return (
    'The daemon may have started, but the process-table read that proves it did not answer: ' +
    `${refusal}. This client cannot verify the launch, and waiting cannot make readiness ` +
    `observable. ${resolveProcessIdentityReadAction(unavailable)}`
  );
}

async function attemptLocalDaemonStartup(
  settings: DaemonClientSettings,
  deadline: number,
): Promise<{ daemon: EnsuredDaemon } | FailedDaemonStartup> {
  let launch: DaemonStartupLaunch;
  const spawnedAtMs = Date.now();
  try {
    // The startup's one absolute deadline, shared by every retry; the launch's Windows birth probe clamps its own read.
    launch = startDaemon(settings, deadline);
  } catch (error) {
    return await recoverFailedDaemonLaunch(settings, error);
  }
  const observation: StartupPhaseObservation = { spawnedAtMs, receipts: {} };
  // Only this launch's own child can reach its channel; each phase's first receipt resets the stall window.
  launch.channel?.onMessage((message) => {
    const phase = parseDaemonStartupProgressMessage(message);
    if (phase && observation.receipts[phase] === undefined)
      observation.receipts[phase] = Date.now();
  });
  const startup = await waitForDaemonStartup(deadline, settings, launch, observation);
  if (startup.kind === 'ready') {
    // Ready means the launch's birth probe can decide nothing more; its CIM query is spent.
    launch.releaseRetirementProbe();
    return { daemon: startup.daemon };
  }
  if (startup.kind === 'retry') {
    return { retry: true, phases: observation };
  }
  if (startup.kind === 'unproven') {
    const startupError = normalizeError(startup.error);
    const identityUnavailable = startup.identityUnavailable;
    return {
      retry: false,
      startError: startupError.message,
      startupError,
      ...(identityUnavailable && isProcessIdentityReadRefusal(identityUnavailable)
        ? {
            reason: DAEMON_UNAVAILABLE_REASONS.startupIdentityUnavailable.reason,
            identityUnavailable,
          }
        : {}),
      daemonProcess: { pid: launch.pid },
      phases: observation,
    };
  }
  return await settledStartupFailure(settings, launch, deadline, startup, observation);
}

/** The failure a settled wait leaves: its reason, the identity evidence, and what the launch proved. */
async function settledStartupFailure(
  settings: DaemonClientSettings,
  launch: DaemonStartupLaunch,
  deadline: number,
  startup: DaemonStartupWaitResult,
  observation: StartupPhaseObservation,
): Promise<FailedDaemonStartup> {
  const { cleanup, joined } = await retireStartupAttempt(settings, launch, deadline);
  const listenDenied =
    startup.kind === 'early_exit' &&
    startup.exit.exitCode === DAEMON_STARTUP_EXIT_CODES.listenDenied;
  // The one place the startup reason is decided: a refused read replaces the progress diagnosis.
  const progressReason: DaemonStartupFailureReason =
    startup.kind === 'stalled'
      ? DAEMON_UNAVAILABLE_REASONS.startupStalled.reason
      : startup.kind === 'ceiling'
        ? DAEMON_UNAVAILABLE_REASONS.startupCeiling.reason
        : listenDenied
          ? DAEMON_UNAVAILABLE_REASONS.startupListenDenied.reason
          : DAEMON_UNAVAILABLE_REASONS.startupExited.reason;
  const identityUnavailable =
    progressReason === DAEMON_UNAVAILABLE_REASONS.startupStalled.reason ||
    progressReason === DAEMON_UNAVAILABLE_REASONS.startupCeiling.reason
      ? readStartupIdentityRefusal(launch)
      : undefined;
  const reason: DaemonStartupFailureReason =
    identityUnavailable === undefined
      ? progressReason
      : DAEMON_UNAVAILABLE_REASONS.startupIdentityUnavailable.reason;
  const available = isRegistrationAvailable(inspectProcessLock(settings.paths.lockPath));
  return {
    cleanup,
    retry: joined && startup.kind === 'early_exit' && !listenDenied && available,
    reason,
    identityUnavailable,
    startError: startup.kind === 'early_exit' ? describeDaemonEarlyExit(startup.exit) : undefined,
    daemonProcess: startup.kind === 'early_exit' ? startup.exit : { pid: launch.pid },
    phases: observation,
  };
}

function readStartupIdentityRefusal(
  launch: DaemonStartupLaunch,
): ProcessIdentityReadUnavailable | undefined {
  if (launch.readIdentity().startTime !== null) return undefined;
  if (!isProcessAlive(launch.pid)) return undefined;
  const unavailable = launch.readBirthUnavailable();
  return unavailable && isProcessIdentityReadRefusal(unavailable) ? unavailable : undefined;
}

async function recoverFailedDaemonLaunch(
  settings: DaemonClientSettings,
  error: unknown,
): Promise<FailedDaemonStartup> {
  const cleanup = settings.ownedStateDir
    ? await stopAndRetireDaemon({
        paths: settings.paths,
        observed: null,
        mode: 'graceful',
        ownedStateDir: settings.ownedStateDir,
        termTimeoutMs: 3_000,
        lockTimeoutMs: 0,
      })
    : await recoverAbandonedDaemonRegistration({
        paths: settings.paths,
        observed: null,
        lockTimeoutMs: 0,
      });
  return {
    cleanup,
    startError: normalizeError(error).message,
    retry: !settings.ownedStateDir && cleanup.status !== 'retained',
  };
}

async function retireStartupAttempt(
  settings: DaemonClientSettings,
  launch: DaemonStartupLaunch,
  deadline: number,
): Promise<{ cleanup: DaemonRetirementResult; joined: boolean }> {
  const cleanup = await stopAndRetireDaemon({
    paths: settings.paths,
    observed: { ...(await launch.readRetirementIdentity()), ownership: 'detached' as const },
    mode: 'graceful',
    ownedStateDir: settings.ownedStateDir,
    termTimeoutMs: Math.min(3_000, remainingStartupBudget(deadline)),
    killTimeoutMs: 1_000,
    lockTimeoutMs: 0,
  });
  const joined = await joinStartup(launch);
  return { cleanup, joined };
}

async function joinStartup(launch: DaemonStartupLaunch): Promise<boolean> {
  return (await settleWithin(() => launch.exited, 1_000)).kind === 'settled';
}

function remainingStartupBudget(deadline?: number): number {
  return deadline === undefined ? Number.POSITIVE_INFINITY : Math.max(0, deadline - Date.now());
}

function isRegistrationAvailable(inspection: ProcessLockInspection): boolean {
  return (
    inspection.state === 'absent' ||
    (inspection.state === 'held' &&
      (inspection.liveness === 'owner-process-dead' ||
        inspection.liveness === 'owner-process-reused'))
  );
}

async function waitForDaemonStartup(
  deadline: number,
  settings: DaemonClientSettings,
  launch: DaemonStartupLaunch,
  observation: StartupPhaseObservation,
): Promise<DaemonStartupWaitResult> {
  let earlyExit: ExecDetachedExit | undefined;
  void launch.exited.then((exit) => {
    earlyExit = exit;
  });
  while (Date.now() < deadline) {
    if (earlyExit) {
      const settled = await judgeExitedDaemonStartup(settings, earlyExit, deadline);
      if (settled) return settled;
    } else {
      const settled = await observeLiveDaemonStartup(settings, launch, deadline, observation);
      // An in-flight exit outranks a `ready` read: the publisher is gone.
      if (settled && !(settled.kind === 'ready' && earlyExit)) return settled;
    }
    await sleep(Math.min(100, remainingStartupBudget(deadline)));
  }
  return classifyExpiredDaemonStartup(settings, launch, earlyExit);
}

/** Judges the wait at an expired deadline; never signals anything. */
function classifyExpiredDaemonStartup(
  settings: DaemonClientSettings,
  launch: DaemonStartupLaunch,
  earlyExit: ExecDetachedExit | undefined,
): DaemonStartupWaitResult {
  // A live lock owner outranks an observed exit; a delivered exit is authoritative for its lifetime.
  const liveLockOwner = isLiveLockOwner(inspectProcessLock(settings.paths.lockPath));
  if (liveLockOwner) return { kind: 'ceiling' };
  if (earlyExit) return { kind: 'early_exit', exit: earlyExit };
  return isLiveLaunchedStartup(launch) ? { kind: 'ceiling' } : { kind: 'exit_unobserved' };
}

function isLiveLaunchedStartup(launch: DaemonStartupLaunch): boolean {
  if (!isProcessAlive(launch.pid)) return false;
  const identity = launch.readIdentity();
  if (!identity.startTime) return true;
  return classifyOwnerLiveness({ owner: identity }) !== 'owner-process-reused';
}

/** A lock owner is a pending startup unless provably dead or reused. */
function isLiveLockOwner(inspection: ProcessLockInspection): boolean {
  return (
    inspection.state === 'held' &&
    inspection.liveness !== 'owner-process-dead' &&
    inspection.liveness !== 'owner-process-reused'
  );
}

async function judgeExitedDaemonStartup(
  settings: DaemonClientSettings,
  exit: ExecDetachedExit,
  deadline: number,
): Promise<DaemonStartupWaitResult | null> {
  const kind = classifyDaemonStartupExit(exit);
  if (kind === 'unproven')
    return { kind: 'unproven', error: daemonRegistrationUnprovenError(settings.paths) };
  if (kind === 'failed') return { kind: 'early_exit', exit };
  return await observeContendingDaemon(settings, deadline);
}

async function observeLiveDaemonStartup(
  settings: DaemonClientSettings,
  launch: DaemonStartupLaunch,
  deadline: number,
  observation: StartupPhaseObservation,
): Promise<DaemonStartupWaitResult | null> {
  const info = await readReadyLaunchedDaemon(settings, launch, deadline);
  if (info) {
    // Readiness is proof, not reachability; a non-answer is unproven, never a repeated null.
    if (hostPlatform() !== 'darwin')
      return { kind: 'ready', daemon: { info, startedByClient: true } };
    const unproven = darwinObservationUnproven(settings.paths, info.pid, info.processStartTime);
    if (!unproven) return { kind: 'ready', daemon: { info, startedByClient: true } };
    launch.releaseRetirementProbe();
    // A real denial keeps the wrapped failure with its evidence; anything else propagates the unproven error itself.
    const refused = unproven.details?.identityUnavailable as
      | ProcessIdentityReadUnavailable
      | undefined;
    if (refused !== undefined && isProcessIdentityReadRefusal(refused))
      return { kind: 'unproven', error: unproven, identityUnavailable: refused };
    throw unproven;
  }
  if (
    isProcessAlive(launch.pid) &&
    Date.now() - lastStartupProgressMs(observation) >= DAEMON_STARTUP_STALL_WINDOW_MS
  ) {
    return { kind: 'stalled' };
  }
  return null;
}

function lastStartupProgressMs(observation: StartupPhaseObservation): number {
  return Object.values(observation.receipts).reduce(
    (latest, timestampMs) => Math.max(latest, timestampMs),
    observation.spawnedAtMs,
  );
}

function describeStartupPhaseTimings(observation: StartupPhaseObservation): Record<string, number> {
  const timings: Record<string, number> = { spawned: 0 };
  for (const [phase, timestampMs] of Object.entries(observation.receipts)) {
    timings[phase] = Math.max(0, timestampMs - observation.spawnedAtMs);
  }
  return timings;
}

function resolveStartupProgressHint(reason: DaemonStartupFailureReason, ceilingMs: number): string {
  if (reason === DAEMON_UNAVAILABLE_REASONS.startupStalled.reason) {
    return (
      `The daemon is alive but made no startup progress for ${DAEMON_STARTUP_STALL_WINDOW_MS / 1000} s. ` +
      `The host can be overloaded. Retry once the host load drops; ${DAEMON_STARTUP_TIMEOUT_ENV} ` +
      `raises only the registration ceiling and does not change this stall window.`
    );
  }
  return (
    `The daemon is alive but did not register within ${Math.round(ceilingMs / 1000)} s. ` +
    `The host can be overloaded. Retry, or raise ${DAEMON_STARTUP_TIMEOUT_ENV}.`
  );
}

function classifyDaemonStartupExit(exit: ExecDetachedExit): 'busy' | 'unproven' | 'failed' {
  if (exit.error || exit.signal) return 'failed';
  switch (exit.exitCode) {
    case DAEMON_STARTUP_EXIT_CODES.busy:
      return 'busy';
    case DAEMON_STARTUP_EXIT_CODES.unproven:
      return 'unproven';
    default:
      return 'failed';
  }
}

async function observeContendingDaemon(
  settings: DaemonClientSettings,
  deadline: number,
): Promise<DaemonStartupWaitResult | null> {
  let winner: DaemonInfo | null;
  try {
    winner = await readReusableLocalDaemon(settings, { deadline, waitForLiveStartup: true });
  } catch (error) {
    if (
      error instanceof AppError &&
      error.details?.reason === DAEMON_UNAVAILABLE_REASONS.registrationUnproven.reason
    )
      return { kind: 'unproven', error };
    throw error;
  }
  if (Date.now() >= deadline) return null;
  if (winner) return { kind: 'ready', daemon: { info: winner, startedByClient: false } };
  const inspection = inspectProcessLock(settings.paths.lockPath);
  if (inspection.state === 'unproven')
    return { kind: 'unproven', error: daemonRegistrationUnprovenError(settings.paths, inspection) };
  return isRegistrationAvailable(inspection) ? { kind: 'retry' } : null;
}

async function readReadyLaunchedDaemon(
  settings: DaemonClientSettings,
  launch: DaemonStartupLaunch,
  deadline: number,
): Promise<DaemonInfo | null> {
  const info = readDaemonInfo(settings.paths.infoPath);
  if (!info || !isLaunchedDaemon(info, launch)) return null;
  let probe: DaemonProbeVerdict;
  try {
    probe = await probeDaemonReachability(
      info,
      settings.transportPreference,
      remainingStartupBudget(deadline),
    );
  } catch (error) {
    const { cleanup, joined } = await retireStartupAttempt(settings, launch, deadline);
    emitDiagnostic({
      level: 'warn',
      phase: 'daemon_startup_observation_failed',
      data: { stateDir: settings.paths.baseDir, cleanup, joined, error: normalizeError(error) },
    });
    if (error instanceof AppError) {
      error.details = {
        ...error.details,
        stateDir: settings.paths.baseDir,
        cleanupResults: [cleanup],
        startupJoined: joined,
      };
    }
    throw error;
  }
  if (probe.denial) {
    // The host refused this client's connect to the daemon it launched, so readiness cannot be
    // observed and the outcome is terminal. It is not a failed startup: the stalled and ceiling paths
    // call `retireStartupAttempt`, which would signal a daemon this client cannot see, and a daemon
    // that registered is healthy — this sandbox is not. The launch stays alive and unretired, so
    // its birth probe is released here: nothing of this client's will read it again.
    launch.releaseRetirementProbe();
    throw daemonConnectDeniedError({
      info,
      denial: probe.denial,
      env: settings.host.env,
      stateDir: settings.paths.baseDir,
    });
  }
  return probe.reachable && Date.now() < deadline ? info : null;
}

function isLaunchedDaemon(info: DaemonInfo, launch: DaemonStartupLaunch): boolean {
  const identity = launch.readIdentity();
  return (
    info.pid === identity.pid &&
    identity.startTime !== null &&
    info.processStartTime === identity.startTime
  );
}

function startDaemon(settings: DaemonClientSettings, deadline: number): DaemonStartupLaunch {
  const launchSpec = resolveDaemonLaunchSpec();
  return launchDaemonProcess({
    paths: settings.paths,
    serverMode: settings.serverMode,
    env: settings.host.env,
    cwd: settings.host.cwd,
    ownedStateDir: settings.ownedStateDir,
    startupDeadlineMs: deadline,
    args: launchSpec.useSrc
      ? ['--experimental-strip-types', launchSpec.srcPath]
      : [launchSpec.distPath],
  });
}

function describeDaemonEarlyExit(exit: ExecDetachedExit): string {
  if (exit.error) return `daemon process ${exit.pid} failed to start: ${exit.error}`;
  if (exit.signal)
    return `daemon process ${exit.pid} exited before readiness with signal ${exit.signal}`;
  return `daemon process ${exit.pid} exited before readiness with code ${exit.exitCode ?? 0}`;
}

function readRecentLogTail(logPath: string): string | undefined {
  return readRecentFileTail(logPath, DAEMON_STARTUP_LOG_TAIL_BYTES);
}

function readRecentFileTail(filePath: string, maxBytes: number): string | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const stats = fs.statSync(filePath);
    if (stats.size <= 0) return undefined;
    const length = Math.min(stats.size, maxBytes);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, stats.size - length);
      const text = buffer.toString('utf8').trim();
      return text.length > 0 ? text : undefined;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}
