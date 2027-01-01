import {
  createRequestCanceledError,
  discloseDispatch,
  discloseUnclassifiedDispatch,
  isRequestCanceledError,
  AppError,
} from '@agent-device/kernel/errors';
import { Deadline, retryWithPolicy, classifyBootFailure, bootFailureHint } from './host.ts';
import { isMacOs, type DeviceInfo } from '@agent-device/kernel/device';
import type { BootFailureReason } from '@agent-device/provision-kit/boot-diagnostics';
import {
  createRunnerCommandRouteResolver,
  invalidateDeviceTunnelIpCache,
  type RunnerCommandRoute,
} from './runner-command-route.ts';
import {
  classifyRunnerStartupFailure,
  isRunnerCommandProvablyUnwritten,
  shouldRetainRunnerSession,
  isUsbmuxDeviceUnattachedError,
  RUNNER_CACHE_RECOVERY_HINT,
  runnerConnectFailureDetails,
  shouldRetryRunnerConnectError,
  type RunnerStartupFailureReason,
} from './runner-error-classification.ts';
import { enrichRunnerStartupFailureWithDeviceStates } from './runner-device-state-enrichment.ts';
import {
  type RunnerCommand,
  RUNNER_ERROR_REASONS,
  requireTokenEnforcingRunner,
  type RunnerEndpoint,
} from './runner-contract.ts';
import { canWorkWithRunnerSession, type RunnerSession } from './runner-session-types.ts';
import type { LocalRunnerLaunchResources } from './runner-disposal.ts';
import {
  runnerLaunchLogClassificationDetails,
  runnerSimulatorSetFailureDetails,
} from './runner-device-set.ts';
import { canFallBackFromUsbmux, postRunnerCommandOverRoute } from './runner-transport.ts';
import type { PhysicalTestmanagerdLogRead } from './runner-testmanagerd-stall.ts';

type RunnerProcessConnectionSession = Pick<
  RunnerSession,
  | 'startupRetryWake'
  | 'launch'
  | 'startupDeviceStates'
  | 'device'
  | 'runnerLogPath'
  | 'state'
  | 'xctestrunArtifact'
>;
export type RunnerConnectionSession = RunnerProcessConnectionSession;

function runnerProcessExited(session: RunnerConnectionSession | undefined): boolean {
  return session?.launch.exited === true;
}

function buildRunnerSessionTerminalError(session: RunnerConnectionSession, port: number): AppError {
  const reason =
    session.state === 'draining' ? 'runner_session_draining' : 'runner_session_stopped';
  return new AppError(
    'COMMAND_FAILED',
    `Runner session became terminal during connect (session ${session.state})`,
    {
      ...runnerConnectFailureDetails(reason),
      port,
      state: session.state,
    },
  );
}

export const RUNNER_STARTUP_TIMEOUT_MS = 45_000;
/**
 * Physical Apple devices run `XCTAutomationSupport`'s 60-second `enabling automation mode`
 * waiter during XCTest runner launch. Aborting `xcodebuild` at the 45-second simulator ceiling
 * interrupts that handshake mid-flight and can leave on-device `testmanagerd` unresponsive until
 * reboot; 75 seconds lets XCTest complete or surface its own error while staying below the
 * 90-second default daemon request timeout.
 */
export const RUNNER_PHYSICAL_STARTUP_TIMEOUT_MS = 75_000;

export function isPhysicalAppleRunnerDevice(
  device?: Pick<DeviceInfo, 'kind' | 'platform' | 'target' | 'appleOs'>,
): boolean {
  return Boolean(device && device.kind === 'device' && !isMacOs(device));
}

export function resolveDefaultRunnerStartupTimeoutMs(
  device?: Pick<DeviceInfo, 'kind' | 'platform' | 'target' | 'appleOs'>,
): number {
  if (isPhysicalAppleRunnerDevice(device)) {
    return RUNNER_PHYSICAL_STARTUP_TIMEOUT_MS;
  }
  return RUNNER_STARTUP_TIMEOUT_MS;
}

/** Retry window for ready sessions and the normal limit on an uptime probe. */
export const RUNNER_READY_PREFLIGHT_TIMEOUT_MS = 1_000;

/** The first wireless probe shares this limit with CoreDevice tunnel discovery. */
export const RUNNER_TUNNEL_PREFLIGHT_TIMEOUT_MS = 2_000;

const RUNNER_CONNECT_ATTEMPT_INTERVAL_MS = 250;
const RUNNER_CONNECT_RETRY_BASE_DELAY_MS = 300;
const RUNNER_CONNECT_RETRY_MAX_DELAY_MS = 2_000;
const RUNNER_CONNECT_REQUEST_TIMEOUT_MS = 20_000;

/**
 * Retries one command until the runner answers. The reply is proven to come from a runner that
 * enforces its token. An answer without one is refused, and is retried only while the launch has yet
 * to report its listener, when another program may be the one answering (#6075).
 */
export async function waitForRunner(
  device: DeviceInfo,
  endpoint: RunnerEndpoint,
  command: RunnerCommand,
  logPath?: string,
  timeoutMs: number = resolveDefaultRunnerStartupTimeoutMs(device),
  session?: RunnerConnectionSession,
  signal?: AbortSignal,
  tunnelPreflightDeadline?: Deadline,
): Promise<Response> {
  const deadline = Deadline.fromTimeoutMs(timeoutMs);
  const port = endpoint.port;
  const { resolveRoute, markUsbmuxUnattached } = createRunnerCommandRouteResolver(
    device,
    port,
    endpoint.http,
  );
  let route = await resolveRoute(deadline.remainingMs());
  let lastError: unknown = null;
  // Every attempt posts the command itself, so the loop gives up "before send" only when no
  // attempt could have written it.
  let commandMayHaveBeenWritten = false;
  const recordAttemptWriteEvidence = (error: unknown): void => {
    if (!isRunnerCommandProvablyUnwritten(error)) commandMayHaveBeenWritten = true;
  };
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / RUNNER_CONNECT_ATTEMPT_INTERVAL_MS));
  let answered: Response | undefined;
  try {
    answered = await retryWithPolicy(
      async ({ attempt, deadline: attemptDeadline }) => {
        const response = await attemptRunnerConnection({
          device,
          endpoint,
          command,
          timeoutMs,
          logPath,
          session,
          route,
          resolveRoute,
          markUsbmuxUnattached,
          signal,
          attemptDeadline,
          tunnelPreflightDeadline: attempt === 1 ? tunnelPreflightDeadline : undefined,
          setRoute: (nextRoute) => {
            route = nextRoute;
          },
          setLastError: (err) => {
            lastError = err;
            recordAttemptWriteEvidence(err);
          },
        }).catch((error: unknown) => {
          if (isRequestCanceledError(error)) recordAttemptWriteEvidence(error);
          throw error;
        });
        if (response) return response;
        throw buildRunnerEndpointProbeError({
          port,
          url: route.url,
          lastError,
          signal,
        });
      },
      {
        maxAttempts,
        baseDelayMs: RUNNER_CONNECT_RETRY_BASE_DELAY_MS,
        maxDelayMs: RUNNER_CONNECT_RETRY_MAX_DELAY_MS,
        jitter: 0.2,
        shouldRetry: shouldRetryRunnerConnectError,
      },
      {
        deadline,
        phase: 'ios_runner_connect',
        signal,
        retryWakeSignal: device.kind === 'simulator' ? session?.startupRetryWake : undefined,
      },
    );
  } catch (error) {
    if (signal?.aborted || isRequestCanceledError(error)) {
      throw canceledRunnerConnect(commandMayHaveBeenWritten);
    }
    if (isUsbmuxDeviceUnattachedError(error)) throw error;
    lastError ??= error;
  }
  if (answered) return requireTokenEnforcingRunner(answered);

  if (signal?.aborted) {
    throw canceledRunnerConnect(commandMayHaveBeenWritten);
  }

  if (session && runnerProcessExited(session)) {
    throw withRunnerWriteEvidence(
      await buildRunnerEarlyExitError({ session, port, logPath }),
      commandMayHaveBeenWritten,
    );
  }
  if (session && !canWorkWithRunnerSession(session)) {
    throw withRunnerWriteEvidence(
      buildRunnerSessionTerminalError(session, port),
      commandMayHaveBeenWritten,
    );
  }
  const testmanagerdLog =
    device.kind === 'device'
      ? (await import('./runner-testmanagerd-stall.ts')).readPhysicalTestmanagerdLog({
          device,
          derivedPath: session?.xctestrunArtifact?.derived,
          launchedAtMs: session?.launch.local?.lease.createdAtMs,
        })
      : undefined;
  throw withRunnerWriteEvidence(
    buildRunnerConnectError({
      device,
      port,
      url: route.url,
      logPath,
      lastError,
      session,
      testmanagerdLog,
    }),
    commandMayHaveBeenWritten,
  );
}

function canceledRunnerConnect(commandMayHaveBeenWritten: boolean): AppError {
  return createRequestCanceledError({ dispatched: commandMayHaveBeenWritten ? 'unknown' : 'no' });
}

/**
 * The cancellation one route reports. It keeps `dispatched: no` only when the failure it replaces
 * proves nothing was written (a refused connect, or a cancel seen before the POST); an abort that
 * interrupted the POST itself proves nothing, so the loop reads it as possibly written.
 */
function canceledRunnerAttempt(error: unknown, signal: AbortSignal | undefined): AppError {
  return createRequestCanceledError(
    isProvablyUnwrittenBeforeCancel(error, signal) ? { dispatched: 'no' } : {},
  );
}

/** The request's shared abort reason is never evidence about one send. */
function isProvablyUnwrittenBeforeCancel(error: unknown, signal: AbortSignal | undefined): boolean {
  return error !== signal?.reason && isRunnerCommandProvablyUnwritten(error);
}

/**
 * An earlier attempt that may have written the command may also have executed it, so the loop's
 * failure is `unknown` whatever a later refused attempt stamped.
 */
function withRunnerWriteEvidence(error: unknown, commandMayHaveBeenWritten: boolean): unknown {
  if (!(error instanceof AppError)) return error;
  return commandMayHaveBeenWritten
    ? discloseDispatch(error, 'unknown')
    : discloseUnclassifiedDispatch(error, 'no');
}

type RunnerRouteResolver = ReturnType<typeof createRunnerCommandRouteResolver>['resolveRoute'];

async function attemptRunnerConnection(params: {
  device: DeviceInfo;
  endpoint: RunnerEndpoint;
  command: RunnerCommand;
  timeoutMs: number;
  logPath?: string;
  session?: RunnerConnectionSession;
  route: RunnerCommandRoute;
  resolveRoute: RunnerRouteResolver;
  markUsbmuxUnattached: () => void;
  signal?: AbortSignal;
  attemptDeadline?: Deadline;
  tunnelPreflightDeadline?: Deadline;
  setRoute: (route: RunnerCommandRoute) => void;
  setLastError: (error: unknown) => void;
}): Promise<Response | null> {
  await ensureRunnerAttemptCanStart(params);
  // Read before the send: an answer to a request sent while the listener was not up yet comes from
  // another program that holds the port, not from this runner (#6075).
  const listenerPending =
    params.session?.state === 'starting' && params.session.startupRetryWake?.aborted === false;

  const attempt = { ...params, listenerPending };
  const primary = await tryPrimaryRunnerRoute(attempt);
  const response =
    primary.response ?? (await tryRefreshedDeviceTunnel(attempt, primary.usedCachedTunnelIp));
  const refusal = response && listenerPending ? runnerTokenRefusal(response) : undefined;
  if (!refusal) return response;

  // The next attempt reads the launch log first, so a failed bind is reported as its own cause.
  params.setLastError(refusal);
  await response?.body?.cancel().catch(() => {});
  return null;
}

function runnerTokenRefusal(response: Response): unknown {
  try {
    requireTokenEnforcingRunner(response);
    return undefined;
  } catch (error) {
    return error;
  }
}

async function ensureRunnerAttemptCanStart(params: {
  endpoint: RunnerEndpoint;
  route: RunnerCommandRoute;
  timeoutMs: number;
  logPath?: string;
  session?: RunnerConnectionSession;
  attemptDeadline?: Deadline;
}): Promise<void> {
  if (params.attemptDeadline?.isExpired()) {
    throw new AppError('COMMAND_FAILED', 'Runner connection deadline exceeded', {
      port: params.endpoint.port,
      timeoutMs: params.timeoutMs,
    });
  }
  if (params.session && runnerProcessExited(params.session)) {
    throw await buildRunnerEarlyExitError({
      session: params.session,
      port: params.endpoint.port,
      logPath: params.logPath,
    });
  }
  if (params.session && !canWorkWithRunnerSession(params.session)) {
    throw buildRunnerSessionTerminalError(params.session, params.endpoint.port);
  }
  // A launch whose log already names a cause the classifier calls terminal will never serve a
  // command, and its child may stay alive to the deadline, so without this the request waits out the
  // whole connect budget before reaching the failure that names the cause (#3449). The verdict is the
  // classifier's over the tail — this adds no matching of its own — and it is acted on only when the
  // table says a retry cannot help, which is the same predicate the retry loop applies to errors.
  // Checked while the session has yet to answer: once a runner has answered, its log is no longer
  // evidence about a boot that demonstrably succeeded. Bounded to the tail an error would quote, read
  // from this generation's offset, and no child process is spawned for it.
  const session = params.session;
  if (session?.state !== 'starting') return;
  const launchLogOutput = session.launch.readLogTail(RUNNER_EARLY_EXIT_LOG_TAIL_BYTES);
  if (!launchLogOutput) return;
  const terminalError = buildRunnerConnectError({
    device: session.device,
    port: params.endpoint.port,
    url: params.route.url,
    logPath: params.logPath,
    lastError: null,
    session,
    launchLogOutput,
  });
  if (!shouldRetryRunnerConnectError(terminalError)) throw terminalError;
}

async function tryPrimaryRunnerRoute(params: {
  device: DeviceInfo;
  endpoint: RunnerEndpoint;
  command: RunnerCommand;
  timeoutMs: number;
  listenerPending: boolean;
  route: RunnerCommandRoute;
  resolveRoute: RunnerRouteResolver;
  signal?: AbortSignal;
  attemptDeadline?: Deadline;
  tunnelPreflightDeadline?: Deadline;
  setRoute: (route: RunnerCommandRoute) => void;
  setLastError: (error: unknown) => void;
  markUsbmuxUnattached: () => void;
}): Promise<{ response: Response | null; usedCachedTunnelIp: boolean }> {
  let route = params.route;
  let usedCachedTunnelIp = false;
  if (params.device.kind === 'device') {
    route = await params.resolveRoute(params.attemptDeadline?.remainingMs());
    usedCachedTunnelIp = route.cachedTunnelIp;
    params.setRoute(route);
  }

  const runRoute = async (
    current: RunnerCommandRoute,
    attemptDeadline = params.attemptDeadline,
  ) => {
    return await tryRunnerRoute(params.device, current, {
      command: params.command,
      endpoint: params.endpoint,
      timeoutMs: params.timeoutMs,
      listenerPending: params.listenerPending,
      signal: params.signal,
      attemptDeadline,
      onUsbmuxUnattached: params.markUsbmuxUnattached,
      onError: (err) => {
        params.setLastError(err);
        // A usbmux-first attempt only learns its cached tunnel address after falling back, and a
        // stale one must still be invalidated.
        if (params.device.kind === 'device' && current.cachedTunnelIp) {
          invalidateDeviceTunnelIpCache(params.device.id);
        }
      },
    });
  };

  const response = await runRoute(route);
  if (response || route.kind !== 'usbmux') return { response, usedCachedTunnelIp };

  // A healthy wireless uptime can outlast the retry window, especially after the tunnel
  // cache expires. Discovery, the first tunnel probe and any stale-address refresh share one limit.
  const tunnelDeadline = params.tunnelPreflightDeadline ?? params.attemptDeadline;
  const fallback = await params.resolveRoute(tunnelDeadline?.remainingMs());
  if (fallback.kind === 'usbmux') return { response: null, usedCachedTunnelIp };
  params.setRoute(fallback);
  return {
    response: await runRoute(fallback, tunnelDeadline),
    usedCachedTunnelIp: fallback.cachedTunnelIp,
  };
}

async function tryRefreshedDeviceTunnel(
  params: {
    device: DeviceInfo;
    endpoint: RunnerEndpoint;
    command: RunnerCommand;
    timeoutMs: number;
    listenerPending: boolean;
    resolveRoute: RunnerRouteResolver;
    signal?: AbortSignal;
    attemptDeadline?: Deadline;
    tunnelPreflightDeadline?: Deadline;
    setRoute: (route: RunnerCommandRoute) => void;
    setLastError: (error: unknown) => void;
  },
  usedCachedTunnelIp: boolean,
): Promise<Response | null> {
  if (params.device.kind !== 'device' || !usedCachedTunnelIp) return null;
  if (params.tunnelPreflightDeadline?.isExpired()) return null;
  const attemptDeadline = params.tunnelPreflightDeadline ?? params.attemptDeadline;
  invalidateDeviceTunnelIpCache(params.device.id);
  const refreshed = await params.resolveRoute(attemptDeadline?.remainingMs(), true);
  params.setRoute(refreshed);
  return await tryRunnerRoute(params.device, refreshed, {
    command: params.command,
    endpoint: params.endpoint,
    timeoutMs: params.timeoutMs,
    listenerPending: params.listenerPending,
    signal: params.signal,
    attemptDeadline,
    onError: params.setLastError,
  });
}

function buildRunnerEndpointProbeError(params: {
  port: number;
  url: string | null;
  lastError: unknown;
  signal?: AbortSignal;
}): AppError {
  if (params.signal?.aborted) {
    throw createRequestCanceledError();
  }
  return new AppError('COMMAND_FAILED', 'Runner endpoint probe failed', {
    port: params.port,
    url: params.url,
    lastError: params.lastError ? String(params.lastError) : undefined,
    ...runnerConnectFailureDetails('runner_endpoint_probe_exhausted'),
  });
}

async function tryRunnerRoute(
  device: DeviceInfo,
  route: RunnerCommandRoute,
  params: {
    command: RunnerCommand;
    endpoint: RunnerEndpoint;
    timeoutMs: number;
    listenerPending: boolean;
    signal?: AbortSignal;
    attemptDeadline?: Deadline;
    onUsbmuxUnattached?: () => void;
    onError: (error: unknown) => void;
  },
): Promise<Response | null> {
  const remainingMs = params.attemptDeadline?.remainingMs() ?? params.timeoutMs;
  try {
    return await postRunnerCommandOverRoute(device, route, {
      endpoint: params.endpoint,
      command: params.command,
      timeoutMs: Math.min(RUNNER_CONNECT_REQUEST_TIMEOUT_MS, remainingMs),
      signal: params.signal,
      closeConnection: params.listenerPending,
    });
  } catch (error) {
    if (params.signal?.aborted || isRequestCanceledError(error)) {
      throw canceledRunnerAttempt(error, params.signal);
    }
    if (route.kind === 'usbmux' && isUsbmuxDeviceUnattachedError(error)) {
      if (!canFallBackFromUsbmux(device, error)) {
        // No tunnel exists for this device, so retrying cannot attach a cable.
        // Throw the typed verdict so its recovery hint survives instead of
        // being replaced by a generic connect failure.
        throw error;
      }
      params.onUsbmuxUnattached?.();
      return null;
    }
    params.onError(error);
    return null;
  }
}

// What an early-exit error quotes of the runner's own log: enough for the boot-failure anchors
// (signing, tunneld, device busy), bounded so a wedged xcodebuild cannot ship a megabyte in details.
const RUNNER_EARLY_EXIT_LOG_TAIL_BYTES = 64 * 1024;

export function resolveRunnerEarlyExitHint(
  message: string,
  stdout: string,
  stderr: string,
  reason?: BootFailureReason,
): string {
  const haystack = `${message}\n${stdout}\n${stderr}`.toLowerCase();
  if (haystack.includes('device is busy') && haystack.includes('connecting')) {
    return 'Target iOS device is still connecting. Keep it unlocked, wait for device trust/connection to settle, then retry.';
  }
  const classified = reason ?? 'IOS_RUNNER_CONNECT_TIMEOUT';
  // Clearing cached build products cannot put a device into a provisioning
  // profile, so that recovery advice is withheld where it would only add noise
  // to an already actionable instruction.
  if (classified === 'IOS_RUNNER_DEVICE_NOT_PROVISIONED') return bootFailureHint(classified);
  return `${bootFailureHint(classified)} ${RUNNER_CACHE_RECOVERY_HINT}`;
}

/** The cause a runner launch log names, in the shape both connect-stage failures publish. */
type RunnerLaunchLogCause = Readonly<{
  message: string;
  reason: RunnerStartupFailureReason;
  hint: string;
  fromLaunchLog: boolean;
  extraDetails?: Readonly<{ testmanagerdLogPath: string }>;
}>;

/**
 * The cause readable from the launch output when the runner never served a command, if any. Which
 * outputs carry a cause, what it is called, and what the sentence beside it says are all decided by the
 * classifier's rows: this reads the tail's verdict and folds the row's own words into the message, so
 * reason, message and hint cannot disagree about which cause this was (#3449). No cause is claimed for
 * anything no row named: the boot-failure classification owns those.
 */
function resolveRunnerLaunchLogCause(params: {
  message: string;
  output: string;
  device: DeviceInfo;
  port: number;
  testmanagerdLog?: PhysicalTestmanagerdLogRead;
}): RunnerLaunchLogCause | undefined {
  const classify = (stderr: string) =>
    classifyRunnerStartupFailure(
      new AppError('COMMAND_FAILED', params.message, {
        stderr,
        port: params.port,
        ...runnerLaunchLogClassificationDetails(params.device),
      }),
    );
  const fromLaunch = classify(params.output);
  if (fromLaunch.messageSuffix) {
    return {
      message: `${params.message}: ${fromLaunch.messageSuffix}`,
      reason: fromLaunch.reason,
      hint: fromLaunch.hint,
      fromLaunchLog: true,
    };
  }
  if (!params.testmanagerdLog) return undefined;
  const fromTestmanagerd = classify(params.testmanagerdLog.text);
  if (!fromTestmanagerd.messageSuffix) return undefined;
  return {
    message: `${params.message}: ${fromTestmanagerd.messageSuffix}`,
    reason: fromTestmanagerd.reason,
    hint: fromTestmanagerd.hint,
    fromLaunchLog: false,
    extraDetails: { testmanagerdLogPath: params.testmanagerdLog.logPath },
  };
}

function buildRunnerConnectError(params: {
  device: DeviceInfo;
  port: number;
  url: string | null;
  logPath?: string;
  lastError: unknown;
  session?: RunnerConnectionSession;
  /** The launch tail already read for this decision; read here when it is absent. */
  launchLogOutput?: string;
  /** Post-deadline physical testmanagerd.log read; never populated mid-handshake. */
  testmanagerdLog?: PhysicalTestmanagerdLogRead;
}): AppError {
  const { device, port, url, logPath, lastError, session } = params;
  const message = 'Runner did not accept connection';
  const retainLastError =
    lastError instanceof AppError &&
    (shouldRetainRunnerSession(lastError) ||
      lastError.details?.reason === RUNNER_ERROR_REASONS.tokenUnsupported.reason);
  const cause = resolveRunnerLaunchLogCause({
    message,
    output:
      params.launchLogOutput ?? session?.launch.readLogTail(RUNNER_EARLY_EXIT_LOG_TAIL_BYTES) ?? '',
    device,
    port,
    testmanagerdLog: retainLastError ? undefined : params.testmanagerdLog,
  });
  if (!cause && retainLastError) return lastError;
  const { fromLaunchLog, extraDetails, reason, hint } = cause ?? {};
  const error = new AppError('COMMAND_FAILED', cause?.message ?? message, {
    port,
    url,
    // A cause read from the launch log has to name the file the reader can check it against; the
    // request's own log is not necessarily that file (#2681).
    logPath: fromLaunchLog ? (session?.runnerLogPath ?? logPath) : logPath,
    ...extraDetails,
    lastError: lastError ? String(lastError) : undefined,
    reason:
      reason ??
      classifyBootFailure({
        error: lastError,
        message,
        context: { platform: 'ios', phase: 'connect' },
      }),
    hint: hint ?? bootFailureHint('IOS_RUNNER_CONNECT_TIMEOUT'),
    ...runnerConnectFailureDetails('runner_connect_refused'),
  });
  // The other way the connect stage gives up: `xcodebuild` is still alive at the deadline. It gets
  // the same enrichment as the early exit below (#2683).
  return enrichRunnerStartupFailureWithDeviceStates(
    error,
    session?.startupDeviceStates,
  ) as AppError;
}

export async function buildRunnerEarlyExitError(params: {
  session: RunnerProcessConnectionSession;
  port: number;
  logPath?: string;
}): Promise<AppError> {
  return params.session.launch.earlyExitError(
    params.port,
    params.logPath,
    params.session.startupDeviceStates,
  );
}

export async function buildLocalRunnerEarlyExitError(
  session: Pick<
    LocalRunnerLaunchResources,
    'testPromise' | 'readLogTail' | 'device' | 'runnerLogPath'
  > &
    Pick<RunnerSession, 'startupDeviceStates'>,
  port: number,
  logPath?: string,
): Promise<AppError> {
  const result = await session.testPromise;
  const message = 'Runner did not accept connection (xcodebuild exited early)';
  // The runner writes its own output file, so the exec result holds nothing for a file-backed
  // child; that file is what an early exit can quote (#2681).
  const output = session.readLogTail?.(RUNNER_EARLY_EXIT_LOG_TAIL_BYTES) ?? '';
  const reason = classifyBootFailure({
    message,
    stdout: output,
    stderr: output,
    context: { platform: 'ios', phase: 'connect' },
  });
  const simulatorSet = runnerSimulatorSetFailureDetails(session.device);
  const launchLogCause = resolveRunnerLaunchLogCause({
    message,
    output,
    device: session.device,
    port,
  });
  // exec-guard-allow: xcodebuild can exit 0 and still count as an early exit;
  // the trio is nested tool context under `xcodebuild`, classified into
  // `reason`/`hint` above — not a process-exit wrap.
  const error = new AppError('COMMAND_FAILED', launchLogCause?.message ?? message, {
    port,
    // The quote always comes from the runner's own file, so that is the file the error has to name;
    // pointing at the request's log would advertise a file that does not contain what is quoted (#2681).
    logPath: session.runnerLogPath ?? logPath,
    xcodebuild: {
      exitCode: result?.exitCode,
      // One merged file since #2681: the tail is reported under `stderr`, which is where readers
      // already look, next to the file it came from.
      stderr: output,
    },
    reason: launchLogCause?.reason ?? reason,
    hint: launchLogCause?.hint ?? resolveRunnerEarlyExitHint(message, output, output, reason),
    ...simulatorSet,
    ...runnerConnectFailureDetails('xcodebuild_exited_early'),
  });
  // The build catch is not the only way a runner stops before serving a command. A locked phone lets
  // the build finish and kills `xcodebuild test-without-building` instead, so nothing reaches that
  // catch and the disk-image state read before the build would be dropped. Same enrichment, applied
  // to the failure this path actually produces (#2683).
  return enrichRunnerStartupFailureWithDeviceStates(error, session.startupDeviceStates) as AppError;
}
