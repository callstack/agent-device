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
  androidAdbForwardsDeviceExitStatus,
  forgetAndroidAdbShellProtocolProbe,
  resetAndroidAdbShellProtocolProbes,
} from './adb-shell-protocol.ts';
import { currentAndroidHostAdbRoute, endAndroidHostAdbRoute } from './adb-provider-scope.ts';
import { androidAdbRouteTeardownTransport, type AndroidAdbRoute } from './adb-transport.ts';
import {
  androidHelperRouteKeys,
  closeAndroidHelperRouteKeys,
  isAndroidHelperStateShared,
  type AndroidSnapshotHelperProcessExit,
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
  stopAndroidSnapshotHelperHostProcess,
  waitForAndroidSnapshotHelperProcessExit,
} from './snapshot-helper-retirement.ts';
import type {
  AndroidAdbExecutor,
  AndroidHelperSessionScope,
  AndroidSnapshotHelperCaptureOptions,
} from './snapshot-helper-types.ts';
import type { AndroidSnapshotHelperInstallCheck } from './snapshot-helper-install.ts';
import {
  buildAndroidSnapshotHelperArgs,
  resolveAndroidSnapshotHelperCaptureOptions,
  type AndroidSnapshotHelperResolvedCaptureOptions,
} from './snapshot-helper-capture.ts';
import {
  allocateAndroidSnapshotHelperSessionPort,
  androidSnapshotHelperSessionLaunchArgs,
  isAndroidSnapshotHelperSessionCommandAcknowledged,
  sendAndroidSnapshotHelperSessionCommand,
  waitForAndroidSnapshotHelperSessionReady,
} from './snapshot-helper-session-protocol.ts';

const SESSION_STOP_TIMEOUT_MS = 1_000;
// SnapshotInstrumentation.finishSafely can spend up to 10 seconds waiting for Android to finish
// connecting UiAutomation. Let an acknowledged quit complete that release before force-killing adb.
const SESSION_GRACEFUL_EXIT_TIMEOUT_MS = 11_000;
const SESSION_PROCESS_EXIT_TIMEOUT_MS = 2_000;
// Persistent capture is an optimization before the required one-shot path. Its native budget only
// bounds the UiAutomation connect wait, so it stays short: a wedged connection must leave time for
// a clean fallback. The traversal itself is unbounded device-side and gets its own share of the
// helper-command budget (`resolveAndroidSnapshotHelperSessionBudgetMs`) rather than a fixed guess.
const SESSION_CAPTURE_TIMEOUT_MS = 2_000;
const SESSION_REQUEST_OVERHEAD_MS = 3_000;
const FORWARD_TIMEOUT_MS = 5_000;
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
  // A start finished after its route closed or its process exited, so the session was never published.
  unpublished: { reason: 'android-snapshot-helper-session-unpublished' },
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
  /**
   * Where this generation is in its life. `ready` until the launch's exit listener observes the
   * helper process end, or a stop takes it out of the registry.
   */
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

/** Waits for a route's running operations, up to a bound, so a close never hangs on one of them. */
async function drainAndroidHelperRouteOperations(deviceKey: string): Promise<void> {
  const entry = routeOperations().get(deviceKey);
  if (!entry) return;
  const drained = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ROUTE_DRAIN_TIMEOUT_MS);
    entry.drained.push(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!drained)
    emitDiagnostic({ level: 'warn', phase: 'android_snapshot_helper_route_drain_timeout' });
}

const transitionsSlot = Symbol('androidSnapshotHelperSessionTransitions');
const transitions = (): Map<string, Promise<void>> =>
  runtimeSlot(transitionsSlot, () => new Map<string, Promise<void>>());
const heldTransitions = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * Runs one start, retire or stop of a device's session after the ones already queued for it, so no
 * two of them interleave across an await. A transition that stops a session on its way runs that
 * stop inline instead of queueing behind itself.
 */
async function inSessionTransition<T>(
  deviceKey: string,
  run: () => Promise<T>,
  /** Ends the wait for the queue, not the transition itself. A stop passes none: it always runs. */
  signal?: AbortSignal,
): Promise<T> {
  const held = heldTransitions.getStore();
  if (held?.has(deviceKey)) return await run();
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
    return await heldTransitions.run(new Set([...(held ?? []), deviceKey]), run);
  } finally {
    release();
    if (transitions().get(deviceKey) === tail) transitions().delete(deviceKey);
  }
}
/** Waits for the transitions queued before this one; a cancellation ends only this wait. */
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
  /** The generations the holders started; a generation another owner started keeps running. */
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
      await stopAndroidHelperGenerations(deviceKey, hold.started);
    }
  }
}

/** The generations one operation started and used, so its release and recovery touch only those. */
type HelperOperationScope = Readonly<{
  parent: HelperOperationScope | undefined;
  started: Set<AndroidSnapshotHelperSession>;
  used: Set<AndroidSnapshotHelperSession>;
}>;
const helperOperationScope = new AsyncLocalStorage<HelperOperationScope>();

function openHelperOperationScope(): HelperOperationScope {
  return { parent: helperOperationScope.getStore(), started: new Set(), used: new Set() };
}

/** Runs one capture as an operation, and stops on release only the generations it started. */
export async function runAndroidHelperOperation<T>(
  deviceKey: string,
  release: boolean,
  run: () => Promise<T>,
): Promise<T> {
  const scope = openHelperOperationScope();
  try {
    return await helperOperationScope.run(scope, run);
  } finally {
    if (release) await stopAndroidHelperGenerations(deviceKey, scope.started);
  }
}

async function stopAndroidHelperGenerations(
  deviceKey: string,
  generations: ReadonlySet<AndroidSnapshotHelperSession>,
): Promise<void> {
  for (const generation of generations) {
    await stopAndroidSnapshotHelperSession(deviceKey, { generation });
  }
}

function recordHelperGeneration(session: AndroidSnapshotHelperSession, created: boolean): void {
  for (let scope = helperOperationScope.getStore(); scope; scope = scope.parent) {
    scope.used.add(session);
    if (created) scope.started.add(session);
  }
}

/**
 * Destructive recovery (a stop and a package-wide reset) may run only when no generation is
 * registered, or the registered one is this operation's: any other is a live owner's helper.
 */
export function mayRecoverAndroidHelperRuntime(deviceKey: string): boolean {
  const current = sessions().get(deviceKey);
  return current === undefined || helperOperationScope.getStore()?.used.has(current) === true;
}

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
 * Starts (or reuses) the session without capturing, so a helper-backed read that is not a snapshot
 * — the gesture viewport — can leave a warm session behind for the gesture that follows instead of
 * paying its own one-shot instrumentation. Answers whether a session is live; `false` means the
 * caller must use the one-shot transport, exactly as when a capture cannot use the session.
 */
export async function ensureAndroidSnapshotHelperSession(
  options: AndroidSnapshotHelperCaptureOptions,
  installCheck: AndroidSnapshotHelperInstallCheck,
): Promise<boolean> {
  return (await acquireAndroidSnapshotHelperSession(options, installCheck)) !== undefined;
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
  await recoverAndroidSnapshotHelperRetirement({
    deviceKey,
    adb: options.adb,
    signal: options.signal,
  });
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
    await stopAndroidSnapshotHelperSession(deviceKey, { force: true, generation: session });
    return undefined;
  }
  return session;
}

async function resolveAndroidSnapshotHelperSession(params: {
  deviceKey: string;
  identity: string;
  options: AndroidSnapshotHelperCaptureOptions;
  installCheck: AndroidSnapshotHelperInstallCheck;
  resolved: AndroidSnapshotHelperResolvedCaptureOptions;
  startBudgetMs: number;
}): Promise<AndroidSnapshotHelperSession | undefined> {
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
      if (session) recordHelperGeneration(session, !existing);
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
  await stopAndroidSnapshotHelperSession(deviceKey, {
    force: cached.state.kind === 'dead',
    generation: cached,
  });
}

/**
 * Starts the helper, or answers `undefined` for a start that failed. A start that failed is not a
 * command that failed — the caller answers with the one-shot transport. Any failure earns the same
 * timed backoff under the capture identity, so a burst of commands does not re-pay a slow failure.
 * An older helper refuses the versioned session mode at launch, so its start fails here like any
 * other and later commands stay one-shot until the backoff expires. No answer marks a build for good.
 */
async function tryStartAndroidSnapshotHelperSession(params: {
  deviceKey: string;
  identity: string;
  options: AndroidSnapshotHelperCaptureOptions;
  installCheck: AndroidSnapshotHelperInstallCheck;
  resolved: AndroidSnapshotHelperResolvedCaptureOptions;
  startBudgetMs: number;
}): Promise<AndroidSnapshotHelperSession | undefined> {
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
 * before any reused capture answered keeps the build one-shot until reset.
 */
export async function retireFailedAndroidSnapshotHelperSession(params: {
  /** The generation whose command failed; a newer one is left alone. */
  session: AndroidSnapshotHelperSession;
  failedAfterMs: number;
  /** Budget of the one-shot capture that answers in place of the failed session. */
  fallbackBudgetMs: number;
  /** The session had already answered a capture, and this one got no answer before its deadline. */
  reusedSessionTimedOut: boolean;
  signal?: AbortSignal;
  cause: unknown;
}): Promise<void> {
  const { deviceKey, identity } = params.session;
  const stopped = await stopAndroidSnapshotHelperSession(deviceKey, {
    force: true,
    generation: params.session,
    signal: params.signal,
    cause: params.cause,
  });
  // Another transition already retired this generation; only the stop that won writes backoff.
  if (!stopped || params.signal?.aborted) return;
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

async function startAndroidSnapshotHelperSession(params: {
  deviceKey: string;
  identity: string;
  options: AndroidSnapshotHelperCaptureOptions;
  resolved: AndroidSnapshotHelperResolvedCaptureOptions;
  startBudgetMs: number;
}): Promise<AndroidSnapshotHelperSession> {
  const startedInEpoch = resetEpoch().value;
  const port = await allocateAndroidSnapshotHelperSessionPort();
  // The host names the abstract socket the helper binds, so the forward and the helper cannot end up
  // describing different sockets, and nothing is left for a helper to derive (#4519).
  const launch = androidSnapshotHelperSessionLaunchArgs(port);
  await params.options.adb(['forward', `tcp:${port}`, launch.forwardTarget], {
    allowFailure: false,
    timeoutMs: FORWARD_TIMEOUT_MS,
    signal: params.options.signal,
  });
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
    // Published only while its route is open, its process lives and no reset began: a close, an exit
    // or a reset during the start leaves nothing for a later command to reach.
    if (
      !isAndroidHelperStateShared(params.deviceKey) ||
      session.state.kind !== 'starting' ||
      resetEpoch().value !== startedInEpoch
    ) {
      throw new AppError('COMMAND_FAILED', 'The helper session ended before it was published.', {
        reason: SNAPSHOT_HELPER_OWNERSHIP_REASONS.unpublished.reason,
      });
    }
    session.state = { kind: 'ready' };
    sessions().set(params.deviceKey, session);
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

function createSessionIdentity(
  build: { deviceKey: string } & AndroidSnapshotHelperSessionHelperIdentity,
  resolved: AndroidSnapshotHelperResolvedCaptureOptions,
): string {
  return JSON.stringify({
    ...build,
    waitForIdleTimeoutMs: resolved.waitForIdleTimeoutMs,
    waitForIdleQuietMs: resolved.waitForIdleQuietMs,
    timeoutMs: resolved.timeoutMs,
    maxDepth: resolved.maxDepth,
    maxNodes: resolved.maxNodes,
  });
}

/**
 * The budgets a session command runs under. `timeoutMs` is the device-side UiAutomation connect
 * wait and stays capture-sized; `commandTimeoutMs` is the transport deadline the socket request
 * waits for, and it is the session's share of the helper-command budget. Deriving that deadline from
 * the connect wait instead (connect wait plus a fixed overhead, 5 s) is what made a screen that
 * merely captures slowly look wedged (tester-army/e2e#841): a React Native debug build repainting a
 * list every second answers ~500 accessibility nodes in 3-12 s, every such capture fell off the
 * session into force-stop, one-shot instrumentation and a restart, and a 3 s read cost 20-40 s.
 */
export function resolveAndroidSnapshotHelperSessionCaptureOptions(
  resolved: AndroidSnapshotHelperResolvedCaptureOptions,
): AndroidSnapshotHelperResolvedCaptureOptions {
  return {
    ...resolved,
    timeoutMs: Math.min(resolved.timeoutMs, SESSION_CAPTURE_TIMEOUT_MS),
    commandTimeoutMs: resolveAndroidSnapshotHelperSessionBudgetMs(resolved.commandTimeoutMs),
  };
}

/**
 * What one session command (a start, a capture) gets out of the helper-command budget it was built
 * with: half of it, so a helper that answers later than a capture-sized guess allows is not pushed
 * off the persistent path, while the one-shot transport that answers a failed session command keeps
 * the other half. Never less than one session command is worth, never more than the budget.
 * Production builds that budget from `ANDROID_SNAPSHOT_HELPER_COMMAND_TIMEOUT_MS` (30 s today, so
 * 15 s here) rather than from the CLI's `--timeout`, whose deadline reaches the wait as an abort.
 */
export function resolveAndroidSnapshotHelperSessionBudgetMs(commandTimeoutMs: number): number {
  return Math.min(
    commandTimeoutMs,
    Math.max(
      Math.floor(commandTimeoutMs / 2),
      SESSION_CAPTURE_TIMEOUT_MS + SESSION_REQUEST_OVERHEAD_MS,
    ),
  );
}

function isAndroidSnapshotHelperSessionEnabled(): boolean {
  const value = requireAndroidAdbHost().environment.AGENT_DEVICE_ANDROID_SNAPSHOT_HELPER_SESSION;
  return value === undefined || !/^(0|false|no|off)$/i.test(value);
}

export async function stopAndroidSnapshotHelperSession(
  deviceKey: string,
  options: {
    /** Skip the graceful quit entirely: kill the host process and stop the device runtime. */
    force?: boolean;
    /**
     * Stop the device runtime even when the quit proved release. Recovery paths — a helper whose
     * output failed content validation — restart the helper on purpose, so they cannot read "it
     * quit politely" as a reason to leave a suspect process owning the runtime.
     */
    resetRuntime?: boolean;
    /** Stop only this generation; a newer session on the device is left alone. */
    generation?: AndroidSnapshotHelperSession;
    signal?: AbortSignal;
    cause?: unknown;
    /** The route's teardown transport, when its owner closes it; else the one the session launched on. */
    adb?: AndroidAdbExecutor;
  } = {},
): Promise<boolean> {
  // A generation that is no longer registered is already stopped; it waits for no queued start.
  if (options.generation !== undefined && sessions().get(deviceKey) !== options.generation) {
    return false;
  }
  return await inSessionTransition(
    deviceKey,
    async () => await stopCurrentAndroidSnapshotHelperSession(deviceKey, options),
  );
}

async function stopCurrentAndroidSnapshotHelperSession(
  deviceKey: string,
  options: NonNullable<Parameters<typeof stopAndroidSnapshotHelperSession>[1]>,
): Promise<boolean> {
  const session = sessions().get(deviceKey);
  if (!session) return false;
  if (options.generation !== undefined && options.generation !== session) return false;
  sessions().delete(deviceKey);
  const exitedOnItsOwn = session.state.kind === 'dead';
  session.state = { kind: 'stopping' };
  if (exitedOnItsOwn) await reportSessionExitedOnItsOwn(deviceKey, session);
  await retireStoppingSession(deviceKey, session, options);
  return true;
}

/** Quits the stopping generation, cleans up after it and records what its release proved. */
async function retireStoppingSession(
  deviceKey: string,
  session: AndroidSnapshotHelperSession,
  options: NonNullable<Parameters<typeof stopAndroidSnapshotHelperSession>[1]>,
): Promise<void> {
  const adb = options.adb ?? session.adb;
  const processExit = observeAndroidSnapshotHelperProcessExit(session.process);
  const force = options.force === true || options.signal?.aborted === true;
  const graceful = await requestGracefulSessionExit(session, processExit, force, options.signal);
  const hostProcessEnded = processExit.hasEnded();
  // The helper releases UiAutomation inside its own quit handling, so a quit it acknowledged and
  // then completed IS the release evidence — but only where the host exit code it is read from
  // belongs to the device. `exited` separates "the helper said it would quit" from "the helper
  // finished quitting" (see AndroidSnapshotHelperProcessExit); the transport probe separates an
  // exit status adb forwarded from the device from one adb invented for a closed connection.
  // Anything less is not evidence, and the device-side stop runs.
  const deviceExitObserved = graceful.acknowledged && graceful.exited;
  const releaseProvenByQuit =
    deviceExitObserved &&
    (await androidAdbForwardsDeviceExitStatus({
      adb,
      ...(isAndroidHelperStateShared(deviceKey) ? { deviceKey } : {}),
      signal: options.signal,
    }));
  const { cleanupTimeoutMs, processExitTimeoutMs } = sessionStopBudgets(
    force,
    options.signal?.aborted === true,
  );
  const [processStopped, cleanup] = await Promise.all([
    stopAndroidSnapshotHelperHostProcess({
      process: session.process,
      processExit,
      timeoutMs: processExitTimeoutMs,
    }),
    settleAndroidSnapshotHelperSessionCleanup({
      adb,
      process: session.process,
      port: session.port,
      packageName: session.helper.packageName,
      timeoutMs: cleanupTimeoutMs,
      forceStopRuntime: options.resetRuntime === true || !releaseProvenByQuit,
    }),
  ]);
  // Teardown never decides what the command reports: what the device said about ownership is
  // recorded for the next acquire, and a command that already answered stays answered.
  const release = await recordAndroidSnapshotHelperRelease({
    deviceKey,
    packageName: session.helper.packageName,
    adb,
    cause: options.cause,
    ...(releaseProvenByQuit ? { release: 'released' as const } : {}),
  });
  emitDiagnostic({
    phase: 'android_snapshot_helper_session_stop',
    data: {
      deviceKey,
      port: session.port,
      capturedCount: session.capturedCount,
      lifetimeMs: Date.now() - session.startedAtMs,
      quitAcknowledged: graceful.acknowledged,
      // With the exit observed but the release unproven, the transport is what failed to prove it.
      quitExitObserved: deviceExitObserved,
      releaseProvenByQuit,
      release,
      forceKilled: !hostProcessEnded && processStopped,
      forced: force || options.signal?.aborted === true,
      externalCleanupTimedOut: cleanup.timedOut,
    },
  });
}

/** A graceful stop waits for the helper; a forced one waits only the grace, less when cancelled. */
function sessionStopBudgets(
  force: boolean,
  cancelled: boolean,
): { cleanupTimeoutMs: number; processExitTimeoutMs: number } {
  if (!force) {
    return {
      cleanupTimeoutMs: FORWARD_TIMEOUT_MS,
      processExitTimeoutMs: SESSION_PROCESS_EXIT_TIMEOUT_MS,
    };
  }
  return {
    cleanupTimeoutMs: cancelled
      ? ANDROID_SNAPSHOT_HELPER_HOST_PROCESS_EXIT_GRACE_MS
      : ANDROID_SNAPSHOT_HELPER_DEVICE_RETIREMENT_TIMEOUT_MS,
    processExitTimeoutMs: ANDROID_SNAPSHOT_HELPER_HOST_PROCESS_EXIT_GRACE_MS,
  };
}

/**
 * Records the exit result of a session whose helper process ended before this stop. Read before
 * teardown, so a process this stop ends has no cause of its own to report; a process that exited may
 * still be flushing its last output, so its streams get a short drain.
 */
async function reportSessionExitedOnItsOwn(
  deviceKey: string,
  session: AndroidSnapshotHelperSession,
): Promise<void> {
  await waitForAndroidSnapshotHelperProcessExit(
    session.processRecord.closed,
    ANDROID_SNAPSHOT_HELPER_HOST_PROCESS_EXIT_GRACE_MS,
  );
  emitDiagnostic({
    level: 'warn',
    phase: 'android_snapshot_helper_session_exited',
    data: {
      deviceKey,
      capturedCount: session.capturedCount,
      instrumentation: session.processRecord.exitResult() ?? session.processRecord.current(),
    },
  });
}

async function requestGracefulSessionExit(
  session: AndroidSnapshotHelperSession,
  processExit: AndroidSnapshotHelperProcessExit,
  force: boolean,
  signal: AbortSignal | undefined,
): Promise<{
  acknowledged: boolean;
  /** The instrumentation this teardown asked to quit then finished on its own, cleanly. */
  exited: boolean;
}> {
  if (force) return { acknowledged: false, exited: false };
  const requestId = `quit-${Date.now()}`;
  try {
    // Written only to the generation this stop retires, checked right before the write.
    const outcome = await sendAndroidSnapshotHelperSessionCommand(
      session,
      `quit ${requestId}`,
      SESSION_STOP_TIMEOUT_MS,
      signal,
      () => session.state.kind === 'stopping',
    );
    const acknowledged =
      outcome.kind === 'answered' &&
      isAndroidSnapshotHelperSessionCommandAcknowledged(outcome.response, requestId);
    const exited =
      acknowledged &&
      (await waitForAndroidSnapshotHelperProcessExit(
        processExit.ended,
        SESSION_GRACEFUL_EXIT_TIMEOUT_MS,
        signal,
      )) &&
      processExit.completedCleanly();
    return { acknowledged, exited };
  } catch {
    return { acknowledged: false, exited: false };
  }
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
  for (const deviceKey of keys) await stopAndroidSnapshotHelperSession(deviceKey);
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
  for (const deviceKey of closeAndroidHelperRouteKeys(route)) {
    try {
      // The keys are revoked, so nothing new starts; what is already running finishes first.
      await drainAndroidHelperRouteOperations(deviceKey);
      await stopAndroidSnapshotHelperSession(deviceKey, {
        cause: 'The route owner closed it.',
        ...(teardown ? { adb: teardown } : {}),
      });
    } finally {
      operationHolds().delete(deviceKey);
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

/** Bumped by each reset, so a start that was waiting for readiness when it began is not published. */
const resetEpochSlot = Symbol('androidSnapshotHelperResetEpoch');
const resetEpoch = (): { value: number } => runtimeSlot(resetEpochSlot, () => ({ value: 0 }));

export async function resetAndroidSnapshotHelperSessions(): Promise<void> {
  resetEpoch().value += 1;
  try {
    // A start still waiting for readiness registers after this reset otherwise; let it land first.
    await Promise.allSettled([...transitions().values()]);
    await Promise.allSettled(
      [...sessions().keys()].map(async (deviceKey) => {
        await stopAndroidSnapshotHelperSession(deviceKey);
      }),
    );
  } finally {
    // One teardown that throws must not leave the next caller believing a session, a pending
    // retirement, or a failed start is still standing.
    sessions().clear();
    transitions().clear();
    failedSessions().clear();
    silentReusedSessions().clear();
    operationHolds().clear();
    resetAndroidSnapshotHelperRetirements();
    resetAndroidAdbShellProtocolProbes();
  }
}
