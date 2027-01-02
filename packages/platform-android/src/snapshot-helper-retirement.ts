import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { shellFragment } from '@agent-device/kernel/device-shell';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { Deadline, openScope, sleep } from '@agent-device/host-kit/retry';
import { findPidToken } from './perf-native-process.ts';
import {
  admittedAdbCommand,
  runAdbShell,
  type AndroidAdbExecutor as AndroidAdbExecutorOrProvider,
  type AndroidAdbProcess,
  type AndroidAdbProvider,
} from './adb-executor.ts';
import {
  currentAndroidHostAdbRoute,
  endAndroidHostAdbRoute,
  resolveAndroidAdbRoute,
  resolveAndroidAdbProvider,
} from './adb-provider-scope.ts';
import type { AndroidAdbRoute } from './adb-transport.ts';
import type { AndroidAdbExecutor } from './snapshot-helper-types.ts';
import { androidAdbForwardsDeviceExitStatus } from './adb-shell-protocol.ts';
import {
  isAndroidSnapshotHelperSessionCommandAcknowledged,
  sendAndroidSnapshotHelperSessionCommand,
} from './snapshot-helper-session-protocol.ts';
import type { AndroidSnapshotHelperSession } from './snapshot-helper-session-lifecycle.ts';

const RETIREMENT_RECOVERY_TIMEOUT_MS = 5_000;
// A force-stopped helper can still be inside Android's process-teardown path when the next acquire
// asks who owns the runtime. Refusing a command is a stronger claim than one read supports, so the
// refusal reads the same fact again after this long.
const RUNTIME_OCCUPANCY_RECHECK_MS = 250;
// Host-process termination is local and should be nearly immediate. Device-side force-stop is an
// adb round trip and needs its own budget; sharing the host grace caused healthy CI force-stops to
// time out before Android could confirm UiAutomation release.
export const ANDROID_SNAPSHOT_HELPER_HOST_PROCESS_EXIT_GRACE_MS = 250;
export const ANDROID_SNAPSHOT_HELPER_DEVICE_RETIREMENT_TIMEOUT_MS = 2_000;
/**
 * Why a command cannot take the device automation runtime at all. The retirement runs for the
 * snapshot capture and the helper-backed touch commands alike.
 */
const SNAPSHOT_HELPER_RUNTIME_REASONS = {
  // Another helper process still holds UiAutomation, so nothing can take the runtime.
  runtimeOccupied: { reason: 'android_snapshot_helper_runtime_occupied' },
} as const satisfies ReasonTable<'android snapshot helper'>;
/**
 * Printed by the device's own shell, and only by it, when the helper process is not running.
 * Exported so a fake device can answer with the real thing.
 */
export const ANDROID_SNAPSHOT_HELPER_NO_HELPER_ANSWER = 'AGENT_DEVICE_NO_HELPER';

/**
 * Whether anything on the device still owns UiAutomation through the helper runtime. `unknown` is
 * reserved for a device that could not be read, never for one that answered slowly or whose
 * `am force-stop` call failed: those say nothing about ownership.
 */
export type AndroidSnapshotHelperRuntimeRelease = 'released' | 'occupied' | 'unknown';

/** A release the last teardown could not prove; settled by the next acquire that reads the device. */
type PendingRetirement = {
  revision?: AbortSignal;
  packageName: string;
  cause: string;
};

const routeIds = new WeakMap<AndroidAdbRoute, number>();
const routeKeys = new WeakMap<AndroidAdbRoute, Set<string>>();
const closedRoutes = new WeakSet<AndroidAdbRoute>();
/** Keys of closed routes: an operation that still holds one keeps its state to itself. */
const closedKeys = new Set<string>();
/** The grammar of a key minted for one operation; no other key matches it. */
const OPERATION_KEY = /^[a-z]+:operation-\d+:/;
let nextRouteId = 1;
let nextOperationId = 1;

export function bindAndroidHelperRoute(device: DeviceInfo, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const adbProvider = resolveAndroidAdbProvider(device);
  return { adbProvider, deviceKey: getAndroidSnapshotHelperSessionDeviceKey(device, adbProvider) };
}

/**
 * The key of a device's helper state on the route a command takes: the install memo, the session,
 * the backoff, the holds, the exit-status probe and the pending retirement. The transport resolves
 * with it, so an explicit provider wins over the request scope, and the request scope over the host
 * adb. Each route has keys of its own, so two routes that use the same serial never share them.
 * A provider without a route, a bare executor and a closed route get a key no other operation can
 * derive, and {@link isAndroidHelperStateShared} answers `false` for it.
 */
export function getAndroidSnapshotHelperSessionDeviceKey(
  device: Pick<DeviceInfo, 'platform' | 'id'>,
  provider?: AndroidAdbProvider | AndroidAdbExecutorOrProvider,
): string {
  const route = resolveAndroidAdbRoute(device, provider);
  if (!route || closedRoutes.has(route)) {
    return `${device.platform}:operation-${nextOperationId++}:${device.id}`;
  }
  let routeId = routeIds.get(route);
  if (routeId === undefined) {
    routeId = nextRouteId++;
    routeIds.set(route, routeId);
  }
  const key = `${device.platform}:route-${routeId}:${device.id}`;
  let keys = routeKeys.get(route);
  if (!keys) {
    keys = new Set();
    routeKeys.set(route, keys);
  }
  keys.add(key);
  return key;
}

/**
 * Whether helper state under this key may outlive the operation that made it: only an open route's
 * may. Operation-local state is never published, so no later operation can borrow it.
 */
export function isAndroidHelperStateShared(deviceKey: string): boolean {
  return !OPERATION_KEY.test(deviceKey) && !closedKeys.has(deviceKey);
}

const admissionsSlot = Symbol('androidHelperAdmissions');
const androidHelperAdmissions = (): {
  value: number;
  reset: number;
  draining: Map<number, Set<string>>;
  host: Map<string, number | 'closing'>;
} =>
  runtimeSlot(admissionsSlot, () => ({ value: 0, reset: 0, draining: new Map(), host: new Map() }));

export function androidHelperEpoch(): number {
  return androidHelperAdmissions().value;
}

export function revokeAndroidHelperAdmissions(): number {
  const state = androidHelperAdmissions();
  state.reset = ++state.value;
  return state.reset;
}

const HELPER_ADMISSION_REASONS = {
  // A reset revoked the operation before it could use the helper.
  revoked: { reason: 'android-snapshot-helper-admission-revoked' },
  // The route closed before the operation could use the helper.
  routeClosed: { reason: 'android-snapshot-helper-route-closed' },
} as const satisfies ReasonTable<'android snapshot helper admission'>;

export function androidHelperAdmissionError(
  deviceKey: string,
  epoch: number,
): AppError | undefined {
  const { host, reset } = androidHelperAdmissions();
  const hostEpoch = host.get(deviceKey) ?? 0;
  const closed = closedKeys.has(deviceKey) || hostEpoch === 'closing' || epoch < hostEpoch;
  if (!closed && epoch >= reset) return;
  const reasons = HELPER_ADMISSION_REASONS;
  return new AppError('COMMAND_FAILED', 'Android helper admission was revoked.', {
    reason: closed ? reasons.routeClosed.reason : reasons.revoked.reason,
    dispatched: 'no',
  });
}

export function isAndroidHelperAdmissionRevoked(error: unknown): boolean {
  const reason = error instanceof AppError ? error.details?.reason : undefined;
  return (
    reason === HELPER_ADMISSION_REASONS.revoked.reason ||
    reason === HELPER_ADMISSION_REASONS.routeClosed.reason
  );
}

/** Keep a host key and its queue until every launch and release on it is accounted for. */
export async function retireAndroidHostRoute(
  serial: string,
  stop: StopRouteKey,
): Promise<readonly string[]> {
  const route = currentAndroidHostAdbRoute(serial);
  if (!route) return [];
  const keys = [...(routeKeys.get(route) ?? [])];
  const state = androidHelperAdmissions();
  if (keys.some((key) => state.host.get(key) === 'closing')) return [];
  for (const key of keys) state.host.set(key, 'closing');
  try {
    const stopped = await retireAndroidHelperKeys(keys, stop, {
      cause: 'The local owner closed it.',
    });
    if (!stopped || keys.some((key) => pendingRetirements().has(key))) return [];
    if (currentAndroidHostAdbRoute(serial) !== route) return [];
    endAndroidHostAdbRoute(serial);
    return closeAndroidHelperRouteKeys(route);
  } finally {
    // A retained key admits only operations that began after this close.
    const epoch = ++state.value;
    for (const key of keys) {
      if (closedKeys.has(key)) state.host.delete(key);
      else state.host.set(key, epoch);
    }
  }
}

/**
 * Closes a route: no key of it is derived again, and an operation that still holds one keeps its
 * state to itself. The answer is the keys its shared state lives under, for the close to stop and
 * clear.
 */
export function closeAndroidHelperRouteKeys(route: AndroidAdbRoute): readonly string[] {
  closedRoutes.add(route);
  const keys = [...(routeKeys.get(route) ?? [])];
  routeKeys.delete(route);
  for (const key of keys) closedKeys.add(key);
  return keys;
}

const pendingRetirementsSlot = Symbol('androidPendingRetirements');
const pendingRetirements = (): Map<string, PendingRetirement> =>
  runtimeSlot(pendingRetirementsSlot, () => new Map<string, PendingRetirement>());

/**
 * Stops the runtime a canceled one-shot helper command left behind and records what could not be proven.
 * The caller's own outcome — usually a cancellation — is what the caller reports; ownership is a
 * device fact recovered before the next command starts work, not a reason to fail this one.
 */
export async function retireCanceledAndroidSnapshotHelperCommand(params: {
  revision?: AbortSignal;
  deviceKey: string;
  packageName: string;
  adb: AndroidAdbExecutor;
  cause: unknown;
  epoch?: number;
}): Promise<void> {
  const epoch = params.epoch ?? androidHelperEpoch();
  await stopAndroidSnapshotHelperRuntime(params);
  await recordAndroidSnapshotHelperRelease({ ...params, epoch });
}

/**
 * Clears the pending release a previous teardown could not prove, before the next command acquires
 * the device. Only a device that says a helper process is still running may block a command here:
 * an `adb` call that failed or ran out of budget is recorded and the command proceeds, because the
 * transport is exactly what such a call measures badly.
 */
export async function recoverAndroidSnapshotHelperRetirement(params: {
  deviceKey: string;
  adb: AndroidAdbExecutor;
  signal?: AbortSignal;
}): Promise<void> {
  const { deviceKey, adb, signal } = params;
  const retirement = pendingRetirements().get(deviceKey);
  if (!retirement) return;
  if (retirement.revision?.aborted) return forgetAndroidSnapshotHelperRetirement(deviceKey);
  const epoch = androidHelperEpoch();
  const probe = { adb, packageName: retirement.packageName };
  let release: AndroidSnapshotHelperRuntimeRelease = 'unknown';
  try {
    await stopAndroidSnapshotHelperRuntime({
      ...probe,
      revision: retirement.revision,
      timeoutMs: RETIREMENT_RECOVERY_TIMEOUT_MS,
      signal,
    });
    signal?.throwIfAborted();
    release = await readAndroidSnapshotHelperRuntimeRelease(probe);
    if (release === 'occupied') {
      // Android may still be tearing down the process. Refuse only after a second positive read.
      await sleep(RUNTIME_OCCUPANCY_RECHECK_MS);
      release = await readAndroidSnapshotHelperRuntimeRelease(probe);
    }
  } finally {
    const stale = collectResetRelease(deviceKey, epoch, release);
    if (!stale && pendingRetirements().get(deviceKey) === retirement) {
      if (release === 'released') pendingRetirements().delete(deviceKey);
      else if (retirement.revision?.aborted) forgetAndroidSnapshotHelperRetirement(deviceKey);
    }
  }
  if (release === 'occupied' && !retirement.revision?.aborted) {
    throw createAndroidSnapshotHelperRuntimeOccupiedError({ deviceKey, ...retirement });
  }
}

/** A reset owns old release evidence only while draining. Never publish it to the next epoch. */
function collectResetRelease(
  deviceKey: string,
  epoch: number,
  release: AndroidSnapshotHelperRuntimeRelease,
): boolean {
  const { reset, draining } = androidHelperAdmissions();
  if (epoch >= reset) return false;
  if (release !== 'released') {
    for (const [cutoff, uncertain] of draining) {
      if (epoch < cutoff) uncertain.add(deviceKey);
    }
  }
  return true;
}

/**
 * Records what one teardown proved about device automation ownership: nothing a command reports
 * through. A release the device confirmed clears the pending retirement; anything else keeps it for
 * the next acquire, which is where a command may be refused for it.
 */
export async function recordAndroidSnapshotHelperRelease(params: {
  revision?: AbortSignal;
  deviceKey: string;
  packageName: string;
  adb: AndroidAdbExecutor;
  cause: unknown;
  deadline?: AbortSignal;
  epoch?: number;
  /** Release the caller already proved, for example by an acknowledged and clean helper quit. */
  release?: AndroidSnapshotHelperRuntimeRelease;
}): Promise<AndroidSnapshotHelperRuntimeRelease> {
  const epoch = params.epoch ?? androidHelperEpoch();
  const release =
    params.release ??
    (await readAndroidSnapshotHelperRuntimeRelease({
      adb: params.adb,
      packageName: params.packageName,
      signal: params.deadline,
    }));
  if (collectResetRelease(params.deviceKey, epoch, release)) return release;
  if (release === 'released') {
    if (!params.revision?.aborted) pendingRetirements().delete(params.deviceKey);
    return release;
  }
  // Operation-local state is never published: no later command could recover the release, so the
  // uncertainty is reported and dropped with the operation.
  const shared = !params.revision?.aborted && isAndroidHelperStateShared(params.deviceKey);
  // A bounded close reports uncertainty once for the key, including a missed deadline.
  if (!shared && params.deadline) return release;
  const causeMessage = params.cause instanceof Error ? params.cause.message : String(params.cause);
  if (shared) {
    pendingRetirements().set(params.deviceKey, {
      packageName: params.packageName,
      cause: causeMessage,
      revision: params.revision,
    });
  }
  emitDiagnostic({
    level: 'warn',
    phase: shared
      ? 'android_snapshot_helper_retirement_pending'
      : 'android_snapshot_helper_release_uncertain',
    data: { deviceKey: params.deviceKey, packageName: params.packageName, release },
  });
  return release;
}

export function isAndroidSnapshotHelperRuntimeOccupiedError(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === SNAPSHOT_HELPER_RUNTIME_REASONS.runtimeOccupied.reason
  );
}

function createAndroidSnapshotHelperRuntimeOccupiedError(params: {
  deviceKey: string;
  packageName: string;
  cause: unknown;
}): AppError {
  const causeMessage = params.cause instanceof Error ? params.cause.message : String(params.cause);
  return new AppError(
    'COMMAND_FAILED',
    'Android automation helper is still holding device automation ownership',
    {
      reason: SNAPSHOT_HELPER_RUNTIME_REASONS.runtimeOccupied.reason,
      deviceKey: params.deviceKey,
      packageName: params.packageName,
      cause: causeMessage,
      hint: 'Retry after the helper process exits, or restart the device if Android keeps reporting the helper as running.',
    },
  );
}

/**
 * Asks the device who owns UiAutomation. Android drops the connection with the process that opened
 * it, so a helper package with no process cannot be holding the device.
 */
async function readAndroidSnapshotHelperRuntimeRelease(params: {
  signal?: AbortSignal;
  adb: AndroidAdbExecutor;
  packageName: string;
}): Promise<AndroidSnapshotHelperRuntimeRelease> {
  try {
    // The marker comes from the device shell, and only from it, so a release is claimed by an answer
    // the transport cannot forge: an adb client that ran out of budget, was killed by a signal, or
    // lost the connection prints nothing at all. No exit status is consulted either, because `adb
    // shell` answers 0 for a device command that failed and the executor has to invent one when the
    // client dies before reporting one.
    const result = await runAdbShell(
      params.adb,
      [
        'pidof',
        params.packageName,
        // `||` is device-shell syntax, not a value: it stays a fragment so the shell parses it as the
        // fallback operator instead of receiving a literal `||` argument.
        shellFragment(`|| echo ${ANDROID_SNAPSHOT_HELPER_NO_HELPER_ANSWER}`),
      ],
      {
        allowFailure: true,
        timeoutMs: ANDROID_SNAPSHOT_HELPER_DEVICE_RETIREMENT_TIMEOUT_MS,
        signal: params.signal,
      },
    );
    const stdout = result.stdout.trim();
    if (findPidToken(stdout)) return 'occupied';
    // A shell with no `pidof` prints the marker too, after it complains, so the answer counts only
    // from a shell that had nothing to say about the command it ran.
    return stdout === ANDROID_SNAPSHOT_HELPER_NO_HELPER_ANSWER && result.stderr.trim().length === 0
      ? 'released'
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function settleAndroidSnapshotHelperSessionCleanup(params: {
  revision?: AbortSignal;
  adb: AndroidAdbExecutor;
  process: AndroidAdbProcess;
  port: number;
  packageName: string;
  timeoutMs: number;
  /**
   * Whether the device runtime still needs `am force-stop`. Only a quit the helper acknowledged
   * AND then completed cleanly proves UiAutomation was released; every forced, timed-out, or
   * aborted teardown must still stop the runtime, because a daemon that dies without sending
   * `quit` would otherwise leave the helper squatting UiAutomation for the next command. Recovery
   * paths that distrust the helper's output require the stop regardless of that evidence.
   */
  forceStopRuntime: boolean;
  deadline?: AbortSignal;
}): Promise<{ timedOut: boolean }> {
  const timeout = AbortSignal.timeout(params.timeoutMs);
  const signal = params.deadline ? AbortSignal.any([timeout, params.deadline]) : timeout;
  const [, forwardRemoved] = await Promise.all([
    params.forceStopRuntime
      ? stopAndroidSnapshotHelperRuntime({
          ...params,
          signal,
        })
      : undefined,
    removeAndroidSnapshotHelperSessionForward({ ...params, signal }),
  ]);
  return { timedOut: signal.aborted || !forwardRemoved };
}

/**
 * Watches one host `adb shell am instrument` child, and remembers whether the end it saw is
 * evidence that the instrumentation FINISHED rather than that the transport merely died.
 */
export type AndroidSnapshotHelperProcessExit = {
  /** Resolves when the process is gone — already resolved when it was gone before observation. */
  ended: Promise<void>;
  /** Whether the process is gone, by any cause. */
  hasEnded(): boolean;
  /**
   * Whether this observation started on a live process that then exited with code 0 and no
   * terminating signal. A signal, a non-zero code, or a process that was already gone says the
   * host child died: adb restarted, the transport dropped, something killed it. None of those say
   * the device-side helper released UiAutomation — it can outlive its host through an open forward.
   */
  completedCleanly(): boolean;
};

export function observeAndroidSnapshotHelperProcessExit(
  childProcess: AndroidAdbProcess,
): AndroidSnapshotHelperProcessExit {
  const endedBeforeObservation = hasAndroidSnapshotHelperProcessEnded(childProcess);
  const ended = endedBeforeObservation
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        childProcess.once('close', () => resolve());
        childProcess.once('exit', () => resolve());
      });
  return {
    ended,
    hasEnded: () => hasAndroidSnapshotHelperProcessEnded(childProcess),
    completedCleanly: () =>
      !endedBeforeObservation && childProcess.exitCode === 0 && childProcess.signalCode == null,
  };
}

/** Whether the host side of an instrumentation session is already gone. */
function hasAndroidSnapshotHelperProcessEnded(childProcess: AndroidAdbProcess): boolean {
  return childProcess.exitCode != null || childProcess.signalCode != null;
}

export async function waitForAndroidSnapshotHelperProcessExit(
  processExit: Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Deadline.fromTimeoutMs(timeoutMs, performance.now());
  const [{ settleWithin }, { awaitWithSignal }] = await Promise.all([
    import('@agent-device/host-kit/settle-within'),
    import('@agent-device/kernel/await-with-signal'),
  ]);
  const outcome = await settleWithin(
    () => awaitWithSignal(processExit, signal),
    deadline.remainingMs(performance.now()),
  ).catch((error: unknown) => {
    if (!signal?.aborted) throw error;
  });
  return outcome?.kind === 'settled';
}

async function stopAndroidSnapshotHelperHostProcess(params: {
  process: AndroidAdbProcess;
  processExit: AndroidSnapshotHelperProcessExit;
  timeoutMs: number;
}): Promise<boolean> {
  if (params.processExit.hasEnded()) return true;
  try {
    params.process.kill('SIGTERM');
  } catch {
    // A completed instrumentation process can reject or ignore the signal.
  }
  return await waitForAndroidSnapshotHelperProcessExit(params.processExit.ended, params.timeoutMs);
}

/**
 * Settles a release the last teardown could not prove, from the other end of the device. The fact
 * that settles it is Android's, not ours: `am instrument` for a package that is already instrumenting
 * force-stops that process first, so a helper that reached ready — which it reports straight after
 * binding its session socket, before it asks for UiAutomation — is the only helper process the device
 * still has. Whatever the old process held is gone with it. The session lifecycle calls this on the
 * way to ready; an unreadable `pidof` must not leave a pending entry that force-stops a live helper
 * on the next acquire. Should the helper ever start sharing its package with another instrumentation
 * target, or report readiness after acquiring UiAutomation instead of before, this settles on a
 * process that may not be the only one, and the pending entry has to stay.
 */
export function settleAndroidSnapshotHelperRetirement(deviceKey: string): void {
  pendingRetirements().delete(deviceKey);
}

export function resetAndroidSnapshotHelperRetirements(): void {
  pendingRetirements().clear();
}

export function forgetAndroidSnapshotHelperRetirement(deviceKey: string): void {
  if (pendingRetirements().delete(deviceKey)) reportUncertainRelease(deviceKey);
}

function reportUncertainRelease(deviceKey: string): void {
  emitDiagnostic({
    level: 'warn',
    phase: 'android_snapshot_helper_release_uncertain',
    data: { deviceKey },
  });
}

const TEARDOWN_TIMEOUT_MS = 10_000;
export const ROUTE_DRAIN_TIMEOUT_MS =
  TEARDOWN_TIMEOUT_MS - ANDROID_SNAPSHOT_HELPER_DEVICE_RETIREMENT_TIMEOUT_MS;
type StopRouteKey = (
  key: string,
  options: AndroidSnapshotHelperSessionStopOptions,
) => Promise<boolean>;

/** Bound the owner's wait even when a transport keeps its queue turn after cancellation. */
export async function retireAndroidHelperKeys(
  keys: readonly string[],
  stop: StopRouteKey,
  {
    resetEpoch,
    ...options
  }: Pick<AndroidSnapshotHelperSessionStopOptions, 'cause' | 'adb'> & { resetEpoch?: number },
): Promise<boolean> {
  const deadline = openScope(undefined, {
    maxMs: TEARDOWN_TIMEOUT_MS,
    expired: () => new Error('Android helper teardown timed out'),
  });
  const { signal } = deadline;
  const uncertain = new Set<string>();
  if (resetEpoch !== undefined) androidHelperAdmissions().draining.set(resetEpoch, uncertain);
  try {
    const results = await Promise.all(
      keys.map(async (key) => {
        const work = stop(key, { ...options, signal, deadline: signal })
          .then((released) => deadline.commit(() => released && !uncertain.has(key)))
          .catch(() => false);
        const { awaitWithSignal } = await import('@agent-device/kernel/await-with-signal');
        const stopped = await awaitWithSignal(work, signal).catch(() => false);
        if (!stopped) reportUncertainRelease(key);
        return stopped;
      }),
    );
    return results.every(Boolean);
  } finally {
    if (resetEpoch !== undefined) androidHelperAdmissions().draining.delete(resetEpoch);
    deadline.close();
  }
}

/**
 * Best-effort device-side stop. Its outcome is never release evidence: whoever needs that reads the
 * device with `readAndroidSnapshotHelperRuntimeRelease`.
 */
export async function stopAndroidSnapshotHelperRuntime(params: {
  revision?: AbortSignal;
  adb: AndroidAdbExecutor;
  packageName: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  const adb = admittedAdbCommand(() => params.revision?.throwIfAborted(), params.adb);
  await runAdbShell(adb, ['am', 'force-stop', params.packageName], {
    allowFailure: true,
    timeoutMs: params.timeoutMs ?? ANDROID_SNAPSHOT_HELPER_DEVICE_RETIREMENT_TIMEOUT_MS,
    ...(params.signal ? { signal: params.signal } : {}),
  }).catch(() => {});
}

async function removeAndroidSnapshotHelperSessionForward(params: {
  adb: AndroidAdbExecutor;
  process: AndroidAdbProcess;
  port: number;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<boolean> {
  params.process.stdin?.end();
  params.process.stdout?.destroy();
  params.process.stderr?.destroy();
  // `allowFailure` already absorbs an adb error, so a rejection is a removal that ran out of budget
  // or was aborted: report it as a timed-out cleanup rather than failing the teardown.
  return await params
    .adb(['forward', '--remove', `tcp:${params.port}`], {
      allowFailure: true,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    })
    .then(
      () => true,
      () => false,
    );
}

const SESSION_STOP_TIMEOUT_MS = 1_000;
// SnapshotInstrumentation.finishSafely can spend up to 10 seconds waiting for Android to finish
// connecting UiAutomation. Let an acknowledged quit complete that release before force-killing adb.
const SESSION_GRACEFUL_EXIT_TIMEOUT_MS = 11_000;
const SESSION_PROCESS_EXIT_TIMEOUT_MS = 2_000;
export const FORWARD_TIMEOUT_MS = 5_000;

export type AndroidSnapshotHelperSessionStopOptions = {
  /** Skip the graceful quit entirely: kill the host process and stop the device runtime. */
  force?: boolean;
  /**
   * Stop the device runtime even when the quit proved release. Recovery paths — a helper whose
   * output failed content validation — restart the helper on purpose, so they cannot read "it
   * quit politely" as a reason to leave a suspect process owning the runtime.
   */
  resetRuntime?: boolean;
  signal?: AbortSignal;
  cause?: unknown;
  /** Unlike caller cancellation, an owner deadline also bounds forced cleanup. */
  deadline?: AbortSignal;
  /** The route's teardown transport, when its owner closes it; else the one the session launched on. */
  adb?: AndroidAdbExecutor;
};

/** Quits the stopping generation, cleans up after it and records what its release proved. */
export async function retireStoppingSession(
  deviceKey: string,
  session: AndroidSnapshotHelperSession,
  options: AndroidSnapshotHelperSessionStopOptions,
): Promise<boolean> {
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
      ...(isAndroidHelperStateShared(deviceKey) &&
      !androidHelperAdmissionError(deviceKey, session.epoch)
        ? { deviceKey }
        : {}),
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
      revision: session.revision,
      process: session.process,
      port: session.port,
      packageName: session.helper.packageName,
      timeoutMs: cleanupTimeoutMs,
      deadline: options.deadline,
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
    epoch: session.epoch,
    revision: session.revision,
    deadline: options.deadline,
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
  return release === 'released';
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
export async function reportSessionExitedOnItsOwn(
  deviceKey: string,
  session: AndroidSnapshotHelperSession,
): Promise<void> {
  await waitForAndroidSnapshotHelperProcessExit(
    session.processRecord.closed,
    ANDROID_SNAPSHOT_HELPER_HOST_PROCESS_EXIT_GRACE_MS,
  );
  const instrumentation = session.processRecord.exitResult() ?? session.processRecord.current();
  emitDiagnostic({
    level: instrumentation.sessionEndReason === 'idle' ? 'info' : 'warn',
    phase: 'android_snapshot_helper_session_exited',
    data: { deviceKey, capturedCount: session.capturedCount, instrumentation },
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
