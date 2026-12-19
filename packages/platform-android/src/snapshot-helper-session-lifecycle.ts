/**
 * Who owns the device's UiAutomation right now, and how that ownership starts and ends.
 *
 * `am instrument` force-stops whatever is already instrumenting the helper package, so a live helper
 * session is device-exclusive state: this module is the only place that starts one, hands it out, and
 * retires it. Commands run OVER a session (snapshot capture, gestures) live in
 * `snapshot-helper-session.ts`; they acquire through here and never reach the registry themselves.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AndroidAdbProcess } from './adb-executor.ts';
import {
  recordInstrumentationProcess,
  type AndroidInstrumentationProcessRecord,
} from './instrumentation-helper.ts';
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import { requireAndroidAdbHost } from './adb-host.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  forgetAndroidAdbShellProtocolProbe,
  resetAndroidAdbShellProtocolProbes,
} from './adb-shell-protocol.ts';
import { currentAndroidHostAdbRoute, endAndroidHostAdbRoute } from './adb-provider-scope.ts';
import { androidAdbRouteTeardownTransport, type AndroidAdbRoute } from './adb-transport.ts';
import {
  androidHelperRouteKeys,
  closeAndroidHelperRouteKeys,
  isAndroidHelperRouteClosed,
  isAndroidHelperStateShared,
  ANDROID_SNAPSHOT_HELPER_DEVICE_RETIREMENT_TIMEOUT_MS,
  ANDROID_SNAPSHOT_HELPER_HOST_PROCESS_EXIT_GRACE_MS,
  forgetAndroidSnapshotHelperRetirement,
  hasPendingAndroidSnapshotHelperRetirement,
  observeAndroidSnapshotHelperProcessExit,
  recoverAndroidSnapshotHelperRetirement,
  recordAndroidSnapshotHelperRelease,
  resetAndroidSnapshotHelperRetirements,
  settleAndroidSnapshotHelperRetirement,
  settleAndroidSnapshotHelperSessionCleanup,
  waitForAndroidSnapshotHelperProcessExit,
  FORWARD_TIMEOUT_MS,
  reportSessionExitedOnItsOwn,
  retireStoppingSession,
  type AndroidSnapshotHelperSessionStopOptions,
} from './snapshot-helper-retirement.ts';
import type {
  AndroidAdbExecutor,
  AndroidHelperSessionScope,
  AndroidSnapshotHelperCaptureOptions,
} from './snapshot-helper-types.ts';
import type { AndroidSnapshotHelperInstallCheck } from './snapshot-helper-install.ts';
import {
  buildAndroidSnapshotHelperArgs,
  createSessionIdentity,
  resolveAndroidSnapshotHelperSessionBudgetMs,
  resolveAndroidSnapshotHelperSessionCaptureOptions,
  resolveAndroidSnapshotHelperCaptureOptions,
  type AndroidSnapshotHelperResolvedCaptureOptions,
} from './snapshot-helper-capture.ts';
import { resetAndroidSnapshotHelperRuntime } from './snapshot-helper-runtime.ts';
import {
  allocateAndroidSnapshotHelperSessionPort,
  androidSnapshotHelperSessionGenerationChanged,
  androidSnapshotHelperSessionLaunchArgs,
  waitForAndroidSnapshotHelperSessionReady,
} from './snapshot-helper-session-protocol.ts';

// A helper that cannot start spends its whole start budget failing, and the one-shot transport that
// answers afterwards still has to run. Retrying that on the very next command is what made commands
// on the slow hosts of #2553 take roughly twice as long, so a failed start or session capture keeps
// the persistent path away for at least this long.
const SESSION_RETRY_FLOOR_MS = 10_000;
// …and for no longer than this, however long the failure took. The floor keeps a burst of commands
// from re-paying an instant failure; the ceiling keeps a host whose helper is simply broken from
// being written off for longer than a working session would have lasted.
const SESSION_RETRY_CEILING_MS = 60_000;
const SNAPSHOT_HELPER_OWNERSHIP_REASONS = {
  // The helper changed or ended before a non-owning read could use its admitted identity.
  identityMismatch: { reason: 'android-snapshot-helper-ownership-mismatch' },
  // A start finished after its route closed, its process exited or a reset began, so it was never published.
  unpublished: { reason: 'android-snapshot-helper-session-unpublished' },
  // The route closed while a one-shot launch waited for its turn, so nothing was launched on it.
  routeClosed: { reason: 'android-snapshot-helper-route-closed' },
} as const satisfies ReasonTable<'android snapshot helper ownership'>;

export type AndroidSnapshotHelperSessionHelperIdentity = {
  packageName: string;
  runner: string;
  helperVersion?: string;
  helperVersionCode?: number;
  sha256?: string;
};

export type AndroidSnapshotHelperSession = {
  identity: string;
  deviceKey: string;
  helper: AndroidSnapshotHelperSessionHelperIdentity;
  port: number;
  /** The secret the helper printed at readiness; it proves each connection, and nothing logs it. */
  secret: Buffer;
  adb: AndroidAdbExecutor;
  process: AndroidAdbProcess;
  /** What the helper process printed and how it ended, for a session that dies on its own. */
  processRecord: AndroidInstrumentationProcessRecord;
  startedAtMs: number;
  capturedCount: number;
  commands: ReadonlySet<string>;
  state: AndroidSnapshotHelperSessionState;
};

export type AndroidSnapshotHelperSessionState =
  | { kind: 'starting' }
  | { kind: 'ready' }
  | { kind: 'dead'; reason: 'process-exit' | 'exchange-failed' }
  | { kind: 'stopping' };

/** A session this caller may run commands on, with the budgets it was started under. */
export type AndroidSnapshotHelperSessionAcquisition = {
  session: AndroidSnapshotHelperSession;
  resolved: AndroidSnapshotHelperResolvedCaptureOptions;
  deviceKey: string;
};

const sessionsSlot = Symbol('androidSnapshotHelperSessions');
const sessions = (): Map<string, AndroidSnapshotHelperSession> =>
  runtimeSlot(sessionsSlot, () => new Map<string, AndroidSnapshotHelperSession>());

/** A failed exchange ends the generation for every later command; its owner still retires it. */
export function markAndroidSnapshotHelperSessionDead(session: AndroidSnapshotHelperSession): void {
  if (session.state.kind === 'ready') session.state = { kind: 'dead', reason: 'exchange-failed' };
}

/** The generation a caller holds is still the device's ready session. */
export function isCurrentAndroidSnapshotHelperSession(
  session: AndroidSnapshotHelperSession,
): boolean {
  return sessions().get(session.deviceKey) === session && session.state.kind === 'ready';
}

type RouteOperations = { running: number; drained: (() => void)[] };
const routeOperationsSlot = Symbol('androidHelperRouteOperations');
const routeOperations = (): Map<string, RouteOperations> =>
  runtimeSlot(routeOperationsSlot, () => new Map<string, RouteOperations>());
const ROUTE_DRAIN_TIMEOUT_MS = 10_000;
const ROUTE_STOP_TURN_TIMEOUT_MS = 2_000;

/** Runs one helper send, one-shot run or hold on a route, so the route's close can drain it. */
export async function trackAndroidHelperRouteOperation<T>(
  deviceKey: string,
  run: () => Promise<T>,
): Promise<T> {
  const entry = routeOperations().get(deviceKey) ?? { running: 0, drained: [] };
  entry.running += 1;
  routeOperations().set(deviceKey, entry);
  try {
    return await run();
  } finally {
    entry.running -= 1;
    if (entry.running === 0) {
      routeOperations().delete(deviceKey);
      for (const drained of entry.drained.splice(0)) drained();
    }
  }
}

const transitionsSlot = Symbol('androidSnapshotHelperSessionTransitions');
const transitions = (): Map<string, Promise<void>> =>
  runtimeSlot(transitionsSlot, () => new Map<string, Promise<void>>());

/**
 * Runs one start, stop, retirement, one-shot launch or recovery after those queued for the key.
 * Nothing inside a turn may queue another turn on the same key.
 */
async function inSessionTransition<T>(
  deviceKey: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const previous = transitions().get(deviceKey) ?? Promise.resolve();
  let release: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Later transitions still wait for `previous`, even when this one gives up its turn.
  const tail = previous.then(() => done);
  transitions().set(deviceKey, tail);
  try {
    await waitForTransitionTurn(previous, signal);
  } catch (error) {
    release();
    throw error;
  }
  try {
    return await run();
  } finally {
    release();
    if (transitions().get(deviceKey) === tail) transitions().delete(deviceKey);
  }
}
async function waitForTransitionTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return await previous;
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    // `previous` never rejects: each transition releases its turn in a `finally`.
    void previous.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

/**
 * Capture identity → when this process may start that helper again after a failed start or a failed
 * session capture. Every entry here is timed, except a build whose reused session went silent twice,
 * which stays one-shot until reset.
 */
const failedSessionsSlot = Symbol('androidSnapshotHelperFailedSessions');
const failedSessions = (): Map<string, number> =>
  runtimeSlot(failedSessionsSlot, () => new Map<string, number>());
/** Capture identities whose reused session went silent and has not answered a reused capture since. */
const silentReusedSessionsSlot = Symbol('androidSnapshotHelperSilentReusedSessions');
const silentReusedSessions = (): Set<string> =>
  runtimeSlot(silentReusedSessionsSlot, () => new Set<string>());

/** Device key → the operations holding the device. Concurrent and nested operations share one hold. */
type AndroidSnapshotHelperOperationHold = {
  holders: number;
  started: Set<AndroidSnapshotHelperSession>;
};
const operationHoldsSlot = Symbol('androidSnapshotHelperOperationHolds');
const operationHolds = (): Map<string, AndroidSnapshotHelperOperationHold> =>
  runtimeSlot(operationHoldsSlot, () => new Map<string, AndroidSnapshotHelperOperationHold>());

/**
 * Runs one backend operation as an owner of the session generation its captures start. Inside the
 * hold, each capture is still a fresh read, but it reuses the held generation instead of releasing
 * it. Other commands on the device piggyback on the held generation as on any live session; the
 * operation's own input dispatch decides whether it uses it. Operations that overlap on one device, nested or concurrent, share the hold: the last
 * holder to return or throw stops the generation the holders started. A generation that was live
 * when the hold began belongs to another owner and keeps running.
 */
export async function holdAndroidSnapshotHelperSessionForOperation<T>(
  deviceKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  return await trackAndroidHelperRouteOperation(
    deviceKey,
    async () => await holdForOperation(deviceKey, operation),
  );
}

async function holdForOperation<T>(deviceKey: string, operation: () => Promise<T>): Promise<T> {
  const hold = operationHolds().get(deviceKey) ?? { holders: 0, started: new Set() };
  hold.holders += 1;
  operationHolds().set(deviceKey, hold);
  const scope = openHelperOperationScope();
  try {
    return await helperOperationScope.run(scope, operation);
  } finally {
    for (const started of scope.started) hold.started.add(started);
    hold.holders -= 1;
    if (hold.holders === 0 && operationHolds().get(deviceKey) === hold) {
      operationHolds().delete(deviceKey);
      await stopAndroidHelperGenerations(hold.started);
    }
  }
}

type HelperOperationScope = {
  readonly parent: HelperOperationScope | undefined;
  readonly epoch: number;
  readonly started: Set<AndroidSnapshotHelperSession>;
  producer?: object;
  releaseOnExit?: boolean;
};
const helperOperationScope = new AsyncLocalStorage<HelperOperationScope>();

function openHelperOperationScope(): HelperOperationScope {
  const parent = helperOperationScope.getStore();
  return { parent, epoch: parent?.epoch ?? resetEpoch().value, started: new Set() };
}

/** Admits one capture; a reset after admission keeps its starts unpublished. */
export async function runAndroidHelperOperation<T>(
  run: (operation: { releaseOnExit?: boolean }) => Promise<T>,
): Promise<T> {
  const scope = openHelperOperationScope();
  try {
    return await helperOperationScope.run(scope, async () => await run(scope));
  } finally {
    if (scope.releaseOnExit) await stopAndroidHelperGenerations(scope.started);
  }
}

async function stopAndroidHelperGenerations(
  generations: ReadonlySet<AndroidSnapshotHelperSession>,
): Promise<void> {
  for (const generation of generations) await stopAndroidSnapshotHelperSession(generation);
}

/** The session or one-shot run whose output the current operation reads. */
export function recordAndroidHelperProducer(producer: object): void {
  const scope = helperOperationScope.getStore();
  if (scope) scope.producer = producer;
}

const producersSlot = Symbol('androidHelperProducers');
const producers = (): Map<string, object> =>
  runtimeSlot(producersSlot, () => new Map<string, object>());

/** A capture can start a helper without taking over an existing generation. */
export async function resolveAndroidSnapshotHelperCaptureOwnership(
  deviceKey: string,
  capture: { transient: boolean; helperSessionScope?: AndroidHelperSessionScope },
): Promise<{ ownsHelperSession: boolean; releaseHelperSession: boolean }> {
  const daemonOwnsHelper = capture.helperSessionScope === 'daemon-session' && !capture.transient;
  if (daemonOwnsHelper) return { ownsHelperSession: true, releaseHelperSession: false };

  const ownsHelperSession = (await getLiveAndroidSnapshotHelperSession(deviceKey)) === undefined;
  return {
    ownsHelperSession,
    releaseHelperSession: ownsHelperSession && !operationHolds().has(deviceKey),
  };
}

/**
 * Reuses the device's session or starts one. A start is a launch of helper instrumentation, so it
 * awaits the command's install check first; a reused session was started after its own.
 */
export async function acquireAndroidSnapshotHelperSession(
  options: AndroidSnapshotHelperCaptureOptions,
  installCheck: AndroidSnapshotHelperInstallCheck,
): Promise<AndroidSnapshotHelperSessionAcquisition | undefined> {
  const { deviceKey } = options;
  const admittedEpoch = helperOperationScope.getStore()?.epoch ?? resetEpoch().value;
  if (!isAndroidHelperStateShared(deviceKey)) {
    // A route-less provider's helper state lives for one operation, and a session outlives it.
    emitDiagnostic({
      phase: 'android_snapshot_helper_session_acquisition',
      data: { outcome: 'operation-local' },
    });
    return undefined;
  }
  if (!isAndroidSnapshotHelperSessionEnabled()) {
    emitDiagnostic({
      phase: 'android_snapshot_helper_session_acquisition',
      data: { outcome: 'disabled' },
    });
    return undefined;
  }
  if (!options.adbProvider?.spawn) {
    emitDiagnostic({
      phase: 'android_snapshot_helper_session_acquisition',
      data: { outcome: 'spawn-unavailable' },
    });
    return undefined;
  }
  const callerResolved = resolveAndroidSnapshotHelperCaptureOptions(options);
  const resolved = resolveAndroidSnapshotHelperSessionCaptureOptions(callerResolved);
  const build = {
    deviceKey,
    packageName: resolved.packageName,
    runner: resolved.runner,
    helperVersion: options.helperVersion,
    helperVersionCode: options.helperVersionCode,
    helperSha256: options.helperSha256,
  };
  const session = await resolveAndroidSnapshotHelperSession({
    deviceKey,
    identity: createSessionIdentity(build, resolved),
    options,
    installCheck,
    resolved,
    startBudgetMs: resolveAndroidSnapshotHelperSessionBudgetMs(callerResolved.commandTimeoutMs),
    admittedEpoch,
  });
  return session ? { session, resolved, deviceKey } : undefined;
}

/**
 * The live session for a device, or `undefined` when none is running. Commands that may only
 * piggyback on an existing session — never start one — read ownership through this.
 */
export async function getLiveAndroidSnapshotHelperSession(
  deviceKey: string,
): Promise<AndroidSnapshotHelperSession | undefined> {
  const session = sessions().get(deviceKey);
  if (session && session.state.kind !== 'ready') {
    await stopAndroidSnapshotHelperSession(session, { force: true });
    return undefined;
  }
  return session;
}

type AndroidSnapshotHelperSessionStart = {
  deviceKey: string;
  identity: string;
  options: AndroidSnapshotHelperCaptureOptions;
  installCheck: AndroidSnapshotHelperInstallCheck;
  resolved: AndroidSnapshotHelperResolvedCaptureOptions;
  startBudgetMs: number;
  admittedEpoch: number;
};

function isAndroidHelperStartAdmitted(params: AndroidSnapshotHelperSessionStart): boolean {
  return (
    isAndroidHelperStateShared(params.deviceKey) && resetEpoch().value === params.admittedEpoch
  );
}

async function resolveAndroidSnapshotHelperSession(
  params: AndroidSnapshotHelperSessionStart,
): Promise<AndroidSnapshotHelperSession | undefined> {
  if (isAndroidSnapshotHelperSessionBackedOff(params.identity)) {
    emitDiagnostic({
      phase: 'android_snapshot_helper_session_acquisition',
      data: { outcome: 'backed-off' },
    });
    return undefined;
  }
  if (params.options.ownsHelperSession === false) {
    const live = sessions().get(params.deviceKey);
    if (live && isReusableAndroidSnapshotHelperSession(live, params.identity)) return live;
    throw new AppError(
      'COMMAND_FAILED',
      'The active Android helper belongs to another capture identity.',
      {
        reason: SNAPSHOT_HELPER_OWNERSHIP_REASONS.identityMismatch.reason,
      },
    );
  }
  return await inSessionTransition(
    params.deviceKey,
    async () => {
      if (!isAndroidHelperStartAdmitted(params)) return undefined;
      await recoverAndroidSnapshotHelperRetirement({
        deviceKey: params.deviceKey,
        adb: params.options.adb,
        signal: params.options.signal,
      });
      await retireUnusableAndroidSnapshotHelperSession(params.deviceKey, params.identity);
      const existing = sessions().get(params.deviceKey);
      // A start queued behind one that failed meets that failure's backoff here.
      if (!existing && isAndroidSnapshotHelperSessionBackedOff(params.identity)) {
        emitDiagnostic({
          phase: 'android_snapshot_helper_session_acquisition',
          data: { outcome: 'backed-off', deviceKey: params.deviceKey },
        });
        return undefined;
      }
      // Checked inside the transition but outside the start's own failure handling, so an install
      // failure stays the command's answer instead of becoming a start backoff.
      if (!existing) await params.installCheck.ensure();
      const session = existing ?? (await tryStartAndroidSnapshotHelperSession(params));
      for (let scope = helperOperationScope.getStore(); scope; scope = scope.parent) {
        if (session && !existing) scope.started.add(session);
      }
      emitDiagnostic({
        phase: 'android_snapshot_helper_session_acquisition',
        data: {
          outcome: existing ? 'reused' : session ? 'created' : 'start-failed',
          deviceKey: params.deviceKey,
        },
      });
      return session;
    },
    params.options.signal,
  );
}

/** Drops a cached session this command cannot write to, so only its forward is left behind. */
async function retireUnusableAndroidSnapshotHelperSession(
  deviceKey: string,
  identity: string,
): Promise<void> {
  const cached = sessions().get(deviceKey);
  if (!cached || isReusableAndroidSnapshotHelperSession(cached, identity)) return;
  // A process that already exited cannot answer the forwarded port, so there is nothing left to ask
  // it to quit gracefully.
  await stopRegisteredSession(deviceKey, cached, { force: cached.state.kind === 'dead' });
}

/**
 * Starts the helper, or answers `undefined` for a start that failed. A start that failed is not a
 * command that failed — the caller answers with the one-shot transport. Any failure earns the same
 * timed backoff under the capture identity, so a burst of commands does not re-pay a slow failure.
 * An older helper refuses the versioned session mode at launch, so its start fails here like any
 * other and later commands stay one-shot until the backoff expires. No answer marks a build for good.
 */
async function tryStartAndroidSnapshotHelperSession(
  params: AndroidSnapshotHelperSessionStart,
): Promise<AndroidSnapshotHelperSession | undefined> {
  const startedAtMs = Date.now();
  try {
    return await startAndroidSnapshotHelperSession(params);
  } catch (error) {
    // The launch failed, so the one-shot run that answers instead checks the install again.
    params.installCheck.forget();
    params.options.signal?.throwIfAborted();
    const reason = error instanceof AppError ? error.details?.reason : undefined;
    failedSessions().set(
      params.identity,
      Date.now() + androidSnapshotHelperSessionRetryAfterMs(Date.now() - startedAtMs),
    );
    emitDiagnostic({
      level: 'warn',
      phase: 'android_snapshot_helper_session_start_failed',
      data: {
        deviceKey: params.deviceKey,
        reason,
        instrumentation: error instanceof AppError ? error.details?.instrumentation : undefined,
        detail: error instanceof Error ? error.message : String(error),
      },
    });
    return undefined;
  }
}

/** A helper build whose last start or capture failed is left alone until its backoff has run out. */
function isAndroidSnapshotHelperSessionBackedOff(identity: string): boolean {
  const retryAtMs = failedSessions().get(identity);
  if (retryAtMs === undefined) return false;
  if (retryAtMs > Date.now()) return true;
  failedSessions().delete(identity);
  return false;
}

/**
 * How long a failed start or capture earns: as long as it spent failing, because a start that burned
 * half a minute on a wedged device would burn another half minute on the next command, bounded so a burst
 * of commands neither re-pays an instant failure nor writes a device off for the rest of the run.
 */
function androidSnapshotHelperSessionRetryAfterMs(failureDurationMs: number): number {
  return Math.min(Math.max(failureDurationMs, SESSION_RETRY_FLOOR_MS), SESSION_RETRY_CEILING_MS);
}

/**
 * Tears down a session whose capture failed and keeps its helper build off the persistent path for
 * as long as a failed start would, counted from when the one-shot capture that answers instead has
 * had its whole budget. A session that timed out once times out again on the same screen, so
 * restarting it on the next attempt or command only spends its budget again before the one-shot
 * transport answers. A cancellation is the caller's deadline, not evidence about the helper, so it
 * earns no backoff. A reused session that went silent is noted, and one that goes silent again
 * before any reused capture answered keeps the build one-shot until reset. A generation another
 * transition retired throws `generation_changed`.
 */
export async function retireFailedAndroidSnapshotHelperSession(params: {
  session: AndroidSnapshotHelperSession;
  command: string;
  failedAfterMs: number;
  /** Budget of the one-shot capture that answers in place of the failed session. */
  fallbackBudgetMs: number;
  /** The session had already answered a capture, and this one got no answer before its deadline. */
  reusedSessionTimedOut: boolean;
  signal?: AbortSignal;
  cause: unknown;
}): Promise<void> {
  const { session } = params;
  const retired = await inGenerationTurn(session, async () => {
    await stopRegisteredSession(session.deviceKey, session, {
      force: true,
      signal: params.signal,
      cause: params.cause,
    });
    if (!params.signal?.aborted) recordFailedSessionBackoff(params);
  });
  if (retired) return;
  params.signal?.throwIfAborted();
  throw androidSnapshotHelperSessionGenerationChanged(params.command, session.port);
}

async function inGenerationTurn(
  generation: AndroidSnapshotHelperSession,
  run: () => Promise<void>,
): Promise<boolean> {
  const { deviceKey } = generation;
  if (sessions().get(deviceKey) !== generation) return false;
  return await inSessionTransition(deviceKey, async () => {
    if (sessions().get(deviceKey) !== generation) return false;
    await run();
    return true;
  });
}

function recordFailedSessionBackoff(params: {
  session: AndroidSnapshotHelperSession;
  failedAfterMs: number;
  fallbackBudgetMs: number;
  reusedSessionTimedOut: boolean;
}): void {
  const { deviceKey, identity } = params.session;
  // A helper that answered and then went silent may have been frozen while idle (#3929: ColorOS
  // freezes the idle helper, force-stop kills it cleanly, and every restarted helper is frozen
  // again). One silence can also be a hiccup of the adb transport, so only a second one keeps this
  // build one-shot until reset.
  if (params.reusedSessionTimedOut && silentReusedSessions().has(identity)) {
    failedSessions().set(identity, Number.POSITIVE_INFINITY);
    emitDiagnostic({
      level: 'warn',
      phase: 'android_snapshot_helper_persistent_session_disabled',
      data: { deviceKey, failedAfterMs: params.failedAfterMs },
    });
    return;
  }
  if (params.reusedSessionTimedOut) silentReusedSessions().add(identity);
  failedSessions().set(
    identity,
    Date.now() +
      params.fallbackBudgetMs +
      androidSnapshotHelperSessionRetryAfterMs(params.failedAfterMs),
  );
}

/** A reused session that answers shows its helper is not frozen, so an earlier silence is dropped. */
export function recordAndroidSnapshotHelperReusedCapture(identity: string): void {
  silentReusedSessions().delete(identity);
}

/**
 * A cached session is worth writing to only while it belongs to this helper build and its
 * instrumentation process is still running. The helper binds its session socket inside that
 * process, so a process that has exited has nobody left to accept on the forwarded port: the
 * command would die on a dead socket and fall back, instead of starting a helper that can answer.
 */
function isReusableAndroidSnapshotHelperSession(
  session: AndroidSnapshotHelperSession,
  identity: string,
): boolean {
  return session.identity === identity && session.state.kind === 'ready';
}

async function startAndroidSnapshotHelperSession(
  params: AndroidSnapshotHelperSessionStart,
): Promise<AndroidSnapshotHelperSession> {
  const port = await allocateAndroidSnapshotHelperSessionPort();
  // The host names the abstract socket the helper binds, so the forward and the helper cannot end up
  // describing different sockets, and nothing is left for a helper to derive (#4519).
  const launch = androidSnapshotHelperSessionLaunchArgs(port);
  await params.options.adb(['forward', `tcp:${port}`, launch.forwardTarget], {
    allowFailure: false,
    timeoutMs: FORWARD_TIMEOUT_MS,
    signal: params.options.signal,
  });
  if (!isAndroidHelperStartAdmitted(params)) {
    await params.options.adb(['forward', '--remove', `tcp:${port}`], {
      allowFailure: true,
      timeoutMs: FORWARD_TIMEOUT_MS,
    });
    throw unpublishedSessionError();
  }
  const sessionArgs = buildAndroidSnapshotHelperArgs(
    { ...params.resolved, emitChunks: false },
    launch,
  );
  const childProcess = params.options.adbProvider!.spawn!(sessionArgs, {
    allowFailure: true,
    captureOutput: false,
  });
  const processRecord = recordInstrumentationProcess(childProcess);
  const session: AndroidSnapshotHelperSession = {
    identity: params.identity,
    deviceKey: params.deviceKey,
    helper: {
      packageName: params.resolved.packageName,
      runner: params.resolved.runner,
      helperVersion: params.options.helperVersion,
      helperVersionCode: params.options.helperVersionCode,
      sha256: params.options.helperSha256,
    },
    port,
    secret: Buffer.alloc(0),
    adb: params.options.adb,
    process: childProcess,
    processRecord,
    startedAtMs: Date.now(),
    capturedCount: 0,
    commands: new Set(),
    state: { kind: 'starting' },
  };
  // Death is observed from the process, not read from its status fields: a provider whose process
  // reports its end only by event is seen the same as one that also sets them.
  const observeExit = () => {
    if (session.state.kind === 'ready' || session.state.kind === 'starting') {
      session.state = { kind: 'dead', reason: 'process-exit' };
    }
  };
  childProcess.once('exit', observeExit);
  childProcess.once('close', observeExit);
  try {
    // A helper that announces itself late is a slow `am instrument`, which the one-shot transport it
    // falls back to pays too, so the wait gets a share of the helper-command budget rather than a
    // smaller guess. The caller's own deadline reaches it as an abort on `options.signal`, which is
    // what bounds this below the budget when the command itself is short.
    const ready = await waitForAndroidSnapshotHelperSessionReady(
      childProcess,
      params.startBudgetMs,
      params.options.signal,
      processRecord,
      launch.socketName,
    );
    session.commands = ready.commands;
    session.secret = ready.secret;
    if (!isAndroidHelperStartAdmitted(params) || session.state.kind !== 'starting') {
      throw unpublishedSessionError();
    }
    session.state = { kind: 'ready' };
    sessions().set(params.deviceKey, session);
    producers().set(params.deviceKey, session);
    failedSessions().delete(params.identity);
    // `am instrument` force-stops whatever is already instrumenting this package, so a helper that
    // reported itself ready is the only helper process the device has left, and the release the
    // previous teardown could not prove went away with the process that owed it. Leaving the entry
    // pending would have the next acquire force-stop the session that just started.
    settleAndroidSnapshotHelperRetirement(params.deviceKey);
    emitDiagnostic({
      phase: 'android_snapshot_helper_session_ready',
      data: {
        deviceKey: params.deviceKey,
        port,
        packageName: params.resolved.packageName,
        runner: params.resolved.runner,
      },
    });
    return session;
  } catch (error) {
    const processExit = observeAndroidSnapshotHelperProcessExit(childProcess);
    try {
      childProcess.kill('SIGTERM');
    } catch {
      // Best effort after startup failure.
    }
    await Promise.all([
      waitForAndroidSnapshotHelperProcessExit(
        processExit.ended,
        ANDROID_SNAPSHOT_HELPER_HOST_PROCESS_EXIT_GRACE_MS,
      ),
      settleAndroidSnapshotHelperSessionCleanup({
        adb: session.adb,
        process: session.process,
        port: session.port,
        packageName: session.helper.packageName,
        timeoutMs: ANDROID_SNAPSHOT_HELPER_DEVICE_RETIREMENT_TIMEOUT_MS,
        // Startup failed before the helper could acknowledge anything, so nothing proves it
        // released UiAutomation.
        forceStopRuntime: true,
      }),
    ]);
    // What this command reports is the failed start, which the caller answers with the one-shot
    // transport. Whether the device is still owned is a fact the next acquire reads.
    await recordAndroidSnapshotHelperRelease({
      deviceKey: params.deviceKey,
      packageName: session.helper.packageName,
      adb: session.adb,
      cause: error,
    });
    throw error;
  }
}

function unpublishedSessionError(): AppError {
  return new AppError('COMMAND_FAILED', 'The helper session ended before it was published.', {
    reason: SNAPSHOT_HELPER_OWNERSHIP_REASONS.unpublished.reason,
  });
}

function isAndroidSnapshotHelperSessionEnabled(): boolean {
  const value = requireAndroidAdbHost().environment.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  return value === undefined || !/^(0|false|no|off)$/i.test(value);
}

/** Stops this generation in its turn; `false` when another transition already retired it. */
export async function stopAndroidSnapshotHelperSession(
  generation: AndroidSnapshotHelperSession,
  options: AndroidSnapshotHelperSessionStopOptions = {},
): Promise<boolean> {
  return await inGenerationTurn(
    generation,
    async () => await stopRegisteredSession(generation.deviceKey, generation, options),
  );
}

async function stopRegisteredSession(
  deviceKey: string,
  session: AndroidSnapshotHelperSession,
  options: AndroidSnapshotHelperSessionStopOptions,
): Promise<void> {
  sessions().delete(deviceKey);
  const exitedOnItsOwn = session.state.kind === 'dead';
  session.state = { kind: 'stopping' };
  if (exitedOnItsOwn) await reportSessionExitedOnItsOwn(deviceKey, session);
  await retireStoppingSession(deviceKey, session, options);
}

/**
 * Runs one one-shot helper launch in the device's turn, as a producer of its own. `am instrument`
 * force-stops whatever instruments the package, so the launch refuses with `generation_changed`
 * while a ready session other than `replacing` holds the device. A dead session, or the one the
 * caller gives up, is stopped first. The launch recovers an unproven release, and a launch that
 * fails cleans up inside the same turn.
 */
export async function runAndroidHelperOneShot<T>(
  params: {
    deviceKey: string;
    adb: AndroidAdbExecutor;
    command: string;
    replacing?: AndroidSnapshotHelperSession;
    signal?: AbortSignal;
  },
  launch: () => Promise<T>,
): Promise<T> {
  const { deviceKey, signal } = params;
  return await trackAndroidHelperRouteOperation(
    deviceKey,
    async () =>
      await inSessionTransition(
        deviceKey,
        async () => {
          if (isAndroidHelperRouteClosed(deviceKey)) {
            throw new AppError('COMMAND_FAILED', 'The helper route closed before the launch.', {
              reason: SNAPSHOT_HELPER_OWNERSHIP_REASONS.routeClosed.reason,
              dispatched: 'no',
            });
          }
          const current = sessions().get(deviceKey);
          if (current?.state.kind === 'ready' && current !== params.replacing) {
            throw androidSnapshotHelperSessionGenerationChanged(params.command, current.port);
          }
          if (current) {
            const force = current.state.kind === 'dead';
            await stopRegisteredSession(deviceKey, current, { force, signal });
          }
          await recoverAndroidSnapshotHelperRetirement({ deviceKey, adb: params.adb, signal });
          const producer = {};
          producers().set(deviceKey, producer);
          recordAndroidHelperProducer(producer);
          return await launch();
        },
        signal,
      ),
  );
}

/** Retires the producer of unusable content, unless a later launch replaced it. */
export async function rejectAndroidHelperContent(params: {
  deviceKey: string;
  adb: AndroidAdbExecutor;
  packageName: string;
  signal?: AbortSignal;
  cause: unknown;
}): Promise<void> {
  const { deviceKey } = params;
  const producer = helperOperationScope.getStore()?.producer;
  if (!producer || producers().get(deviceKey) !== producer) return;
  await inSessionTransition(
    deviceKey,
    async () => {
      if (producers().get(deviceKey) !== producer) return;
      const session = sessions().get(deviceKey);
      if (session === producer) {
        await stopRegisteredSession(deviceKey, session, {
          resetRuntime: true,
          signal: params.signal,
          cause: params.cause,
        });
      } else if (!session) {
        await resetAndroidSnapshotHelperRuntime(params);
      }
    },
    params.signal,
  );
}

/**
 * Closes the host route to a device for the local owner that is closing: its session stops, and
 * the next host command takes a new route. Routes of leases and provider sessions on the same serial
 * are not this owner's, so they keep running. A stop that could not prove the release keeps the
 * route, so the next host command recovers the release on the same device before it starts work.
 */
export async function stopAndroidHostSnapshotHelperSession(
  device: Pick<DeviceInfo, 'id'>,
): Promise<void> {
  const route = currentAndroidHostAdbRoute(device.id);
  if (!route) return;
  const keys = androidHelperRouteKeys(route);
  const deadline = AbortSignal.timeout(ROUTE_DRAIN_TIMEOUT_MS);
  for (const deviceKey of keys) {
    await closeAndroidHelperRouteKey(deviceKey, deadline, 'The local owner closed it.');
  }
  if (keys.some(hasPendingAndroidSnapshotHelperRetirement)) return;
  endAndroidHostAdbRoute(device.id);
  await closeAndroidAdbRoute(route);
}

/**
 * Closes one route for its owner, before the owner releases the lease or disconnects the tunnel.
 * Later commands on the route keep operation-local state, so its install memo is never read again. Each session stops through the route's
 * teardown transport when it has one, since a lease's public transport stops answering first. A
 * release the close cannot prove is reported, not kept for a later owner, and nothing is resolved by
 * serial.
 */
export async function closeAndroidAdbRoute(route: AndroidAdbRoute): Promise<void> {
  const teardown = androidAdbRouteTeardownTransport(route);
  const deadline = AbortSignal.timeout(ROUTE_DRAIN_TIMEOUT_MS);
  for (const deviceKey of closeAndroidHelperRouteKeys(route)) {
    try {
      await closeAndroidHelperRouteKey(deviceKey, deadline, 'The route owner closed it.', teardown);
    } finally {
      operationHolds().delete(deviceKey);
      producers().delete(deviceKey);
      if (forgetAndroidSnapshotHelperRetirement(deviceKey)) {
        emitDiagnostic({
          level: 'warn',
          phase: 'android_snapshot_helper_release_uncertain',
          data: { deviceKey },
        });
      }
      forgetAndroidAdbShellProtocolProbe(deviceKey);
    }
  }
}

async function closeAndroidHelperRouteKey(
  deviceKey: string,
  deadline: AbortSignal,
  cause: string,
  adb?: AndroidAdbExecutor,
): Promise<void> {
  const entry = routeOperations().get(deviceKey);
  const operations = entry && new Promise<void>((resolve) => entry.drained.push(resolve));
  const drained = Promise.all([operations, transitions().get(deviceKey)]).then(() => {});
  if (!(await waitForAndroidSnapshotHelperProcessExit(drained, ROUTE_DRAIN_TIMEOUT_MS, deadline))) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_snapshot_helper_route_drain_timeout',
      data: { deviceKey },
    });
  }
  // The drain bounds the wait for running work, not whether the registered session stops.
  const turn = new AbortController();
  const turnTimer = setTimeout(() => turn.abort(), ROUTE_STOP_TURN_TIMEOUT_MS);
  let turnTaken = false;
  await inSessionTransition(
    deviceKey,
    async () => {
      turnTaken = true;
      const session = sessions().get(deviceKey);
      if (session) {
        await stopRegisteredSession(deviceKey, session, { cause, ...(adb ? { adb } : {}) });
      }
    },
    turn.signal,
  ).catch(() => {});
  clearTimeout(turnTimer);
  // A stop that ran and failed leaves its pending release for the caller to report.
  if (!turnTaken) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_snapshot_helper_release_uncertain',
      data: { deviceKey },
    });
  }
}

/** Bumped by each reset, so a command admitted before it starts and publishes nothing. */
const resetEpochSlot = Symbol('androidSnapshotHelperResetEpoch');
const resetEpoch = (): { value: number } => runtimeSlot(resetEpochSlot, () => ({ value: 0 }));

export async function resetAndroidSnapshotHelperSessions(): Promise<void> {
  resetEpoch().value += 1;
  try {
    await Promise.allSettled(transitions().values());
    for (const [deviceKey, session] of sessions()) {
      await inSessionTransition(deviceKey, async () => {
        if (sessions().get(deviceKey) === session) {
          await stopRegisteredSession(deviceKey, session, {});
        }
      });
    }
  } finally {
    // One teardown that throws must not leave the next caller believing a pending
    // retirement, or a failed start is still standing.
    failedSessions().clear();
    silentReusedSessions().clear();
    operationHolds().clear();
    producers().clear();
    resetAndroidSnapshotHelperRetirements();
    resetAndroidAdbShellProtocolProbes();
  }
}
