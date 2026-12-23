import { isDeepLinkTarget } from './open-target.ts';
import {
  LAUNCH_CONSOLE_DIRECT_APP_ONLY_MESSAGE,
  LAUNCH_CONSOLE_IOS_SIMULATOR_ONLY_MESSAGE,
} from './launch-console.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { isIosFamily } from '@agent-device/kernel/device';
import {
  AppError,
  discloseDispatchAfterSteps,
  INTERACTOR_BINDING_REFUSAL_REASONS,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { ApplicationLaunchReport, Interactor, RunnerContext } from './interactor-types.ts';
import type {
  ApplicationLifecycleExecution,
  ApplicationLifecycleProviderInteractorResolver,
  ApplicationLifecycleRuntimeOperations,
  OpenApplicationInput,
  OpenApplicationOutcome,
  OpenApplicationTiming,
  OpenTargetResolution,
  OpenTargetResolutionInput,
} from './application-lifecycle-runtime.ts';

/** Why `open` refuses before it resolves an interactor for the chosen owner. */
const APPLICATION_LIFECYCLE_ADMISSION_REFUSAL_REASONS = {
  // --launch-console was asked for on an app-launch owner that cannot stream a console.
  launchConsoleUnadmitted: { reason: 'launch-console-owner-unadmitted' },
} as const satisfies ReasonTable<'open'>;

/**
 * The exact request-bound interactor authority for a lifecycle operation.  It is deliberately
 * smaller than a platform runtime: platform packages own target, runner, hint, and durable-state
 * mechanics; this port only turns an already-selected owner into an interactor without consulting
 * ambient provider request state.
 */
export type ApplicationLifecycleInteractorBinding = Readonly<{
  device: DeviceInfo;
  signal: AbortSignal;
  resolveInteractor(
    execution: ApplicationLifecycleExecution,
    appBundleId?: string,
  ): Promise<Interactor>;
}>;

export type LocalApplicationLifecycleInteractorResolver = (
  device: DeviceInfo,
  runner: RunnerContext,
) => Promise<Interactor>;

/** Builds the stable runner context shared by direct package lifecycle operations. */
function applicationLifecycleRunnerContext(
  execution: ApplicationLifecycleExecution,
  appBundleId: string | undefined,
  signal: AbortSignal,
): RunnerContext {
  return {
    requestId: execution.requestId,
    signal,
    appBundleId,
    verbose: execution.verbose,
    logPath: execution.logPath,
    traceLogPath: execution.traceLogPath,
    iosXctestrunFile: execution.iosXctestrunFile,
    iosXctestDerivedDataPath: execution.iosXctestDerivedDataPath,
    iosXctestEnvDir: execution.iosXctestEnvDir,
    runnerLeaseContext: execution.runnerLeaseContext,
  };
}

type ApplicationLifecycleInteractorBindingParams =
  | Readonly<{
      device: DeviceInfo;
      signal: AbortSignal;
      resolveLocalInteractor: LocalApplicationLifecycleInteractorResolver;
      ownership: 'local';
    }>
  | Readonly<{
      device: DeviceInfo;
      signal: AbortSignal;
      ownership: Readonly<{
        kind: 'provider';
        resolveInteractor: ApplicationLifecycleProviderInteractorResolver;
      }>;
    }>;

/**
 * Captures selected-owner interactor authority at bind time. A provider resolver that no longer
 * has a live session fails closed; it never falls through to local adb, simctl, or runner code.
 */
function bindApplicationLifecycleInteractor(
  params: ApplicationLifecycleInteractorBindingParams,
): ApplicationLifecycleInteractorBinding {
  const { device, signal, ownership } = params;
  return Object.freeze({
    device,
    signal,
    resolveInteractor: async (execution, appBundleId) => {
      const runner = applicationLifecycleRunnerContext(execution, appBundleId, signal);
      if (ownership === 'local') return await params.resolveLocalInteractor(device, runner);
      if (execution.launchConsole) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          '--launch-console is supported only for a local or Limrun iOS simulator app launch',
          {
            reason: APPLICATION_LIFECYCLE_ADMISSION_REFUSAL_REASONS.launchConsoleUnadmitted.reason,
            deviceId: device.id,
            hint: 'Remove --launch-console, or use a local or Limrun iOS simulator for launch output.',
          },
        );
      }
      const interactor = ownership.resolveInteractor(runner);
      if (interactor) return interactor;
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'Provider-owned application lifecycle operation has no bound provider interactor.',
        {
          reason: INTERACTOR_BINDING_REFUSAL_REASONS.providerInteractorMissing.reason,
          deviceId: device.id,
        },
      );
    },
  });
}

/** Local packages receive only the selected local interactor construction port. */
export function bindLocalApplicationLifecycleInteractor(
  params: Readonly<{
    device: DeviceInfo;
    signal: AbortSignal;
    resolveInteractor: LocalApplicationLifecycleInteractorResolver;
  }>,
): ApplicationLifecycleInteractorBinding {
  return bindApplicationLifecycleInteractor({
    device: params.device,
    signal: params.signal,
    resolveLocalInteractor: params.resolveInteractor,
    ownership: 'local',
  });
}

/** Provider packages never receive a local interactor path for their selected lifecycle owner. */
export function bindProviderApplicationLifecycleInteractor(
  params: Readonly<{
    device: DeviceInfo;
    signal: AbortSignal;
    resolveInteractor: ApplicationLifecycleProviderInteractorResolver;
  }>,
): ApplicationLifecycleInteractorBinding {
  return bindApplicationLifecycleInteractor({
    device: params.device,
    signal: params.signal,
    ownership: { kind: 'provider', resolveInteractor: params.resolveInteractor },
  });
}

/**
 * Canonical direct open semantics used only after a package lifecycle binding has admitted the
 * operation. It intentionally has no device-resolution or platform-mechanics branches.
 */
export async function invokeApplicationOpen(
  params: Readonly<{
    device: DeviceInfo;
    interactor: Interactor;
    positionals: readonly string[];
    appBundleId?: string;
    execution: ApplicationLifecycleExecution;
    terminateRunningApp?: boolean;
  }>,
): Promise<ApplicationLaunchReport | void> {
  const { device, positionals, execution } = params;
  const { app, url } = parseOpenPositionals(positionals);
  if (!app) {
    await invokeDeviceOpen(params);
    return;
  }
  assertOpenDeviceSupport(device, execution);
  if (url !== undefined) return await invokeApplicationUrlOpen(params, app, url);
  return await invokeApplicationTargetOpen(params, app);
}

type DirectOpenParameters = Readonly<{
  device: DeviceInfo;
  interactor: Interactor;
  positionals: readonly string[];
  appBundleId?: string;
  execution: ApplicationLifecycleExecution;
  terminateRunningApp?: boolean;
}>;

/**
 * The app and URL that `open <app|url> [url]` names. Its refusals hold for every owner. They carry no
 * dispatch verdict, because an owner may already have closed the app for a relaunch.
 */
export function parseOpenPositionals(positionals: readonly string[]): {
  app?: string;
  url?: string;
} {
  const refuse = (message: string) => new AppError('INVALID_ARGS', message);
  const [app, url, ...rest] = positionals;
  if (rest.length > 0) throw refuse('open accepts at most two arguments: <app|url> [url]');
  if (url !== undefined && isDeepLinkTarget(app ?? '')) {
    throw refuse('open <app> <url> requires an app target as the first argument');
  }
  if (url !== undefined && !isDeepLinkTarget(url)) {
    throw refuse('open <app> <url> requires a valid URL target');
  }
  return { app, url };
}

async function invokeDeviceOpen(params: DirectOpenParameters): Promise<void> {
  if (params.execution.launchConsole) {
    throw new AppError('INVALID_ARGS', '--launch-console requires an app target');
  }
  if (params.execution.launchArgs && params.execution.launchArgs.length > 0) {
    throw new AppError('INVALID_ARGS', '--launch-args requires an app target');
  }
  await params.interactor.openDevice();
}

function assertOpenDeviceSupport(
  device: DeviceInfo,
  execution: ApplicationLifecycleExecution,
): void {
  if (execution.launchConsole && (!isIosFamily(device) || device.kind !== 'simulator')) {
    throw new AppError('UNSUPPORTED_OPERATION', LAUNCH_CONSOLE_IOS_SIMULATOR_ONLY_MESSAGE);
  }
  if (device.platform === 'linux' && execution.launchArgs && execution.launchArgs.length > 0) {
    throw new AppError('UNSUPPORTED_OPERATION', '--launch-args is not supported on Linux.');
  }
}

async function invokeApplicationUrlOpen(
  params: DirectOpenParameters,
  app: string,
  url: string,
): Promise<ApplicationLaunchReport | void> {
  if (params.execution.launchConsole) {
    throw new AppError('INVALID_ARGS', LAUNCH_CONSOLE_DIRECT_APP_ONLY_MESSAGE);
  }
  if (params.execution.clearAppState)
    await params.interactor.setSetting('clear-app-state', 'clear', app);
  return await params.interactor.open(app, {
    ...(params.execution.metroRoutePort ? { metroRoutePort: params.execution.metroRoutePort } : {}),
    activity: params.execution.activity,
    appBundleId: params.appBundleId,
    launchArgs: params.execution.launchArgs ? [...params.execution.launchArgs] : undefined,
    terminateRunningApp: params.terminateRunningApp,
    url,
  });
}

async function invokeApplicationTargetOpen(
  params: DirectOpenParameters,
  app: string,
): Promise<ApplicationLaunchReport | void> {
  const { execution, interactor } = params;
  if (execution.launchConsole && isDeepLinkTarget(app)) {
    throw new AppError('INVALID_ARGS', LAUNCH_CONSOLE_DIRECT_APP_ONLY_MESSAGE);
  }
  if (execution.clearAppState) {
    if (isDeepLinkTarget(app)) {
      throw new AppError(
        'INVALID_ARGS',
        'Clearing app state requires an app target, not a deep link.',
      );
    }
    await interactor.setSetting('clear-app-state', 'clear', app);
  }
  return await interactor.open(app, {
    ...(execution.metroRoutePort ? { metroRoutePort: execution.metroRoutePort } : {}),
    activity: execution.activity,
    appBundleId: params.appBundleId,
    launchConsole: execution.launchConsole,
    launchArgs: execution.launchArgs ? [...execution.launchArgs] : undefined,
    terminateRunningApp: params.terminateRunningApp,
  });
}

/**
 * How an owner turns the requested `open` target into application identity. `bundle-id` owners
 * address applications by a dotted identifier and keep the session's current one otherwise;
 * `app-name` owners have no bundle identity to resolve.
 */
export type DirectOpenTargetIdentity = 'bundle-id' | 'app-name';

export type DirectApplicationLifecycleParams = Readonly<{
  binding: ApplicationLifecycleInteractorBinding;
  /** Names the owner in the failure reported for an operation it does not implement. */
  owner: string;
  openTargetIdentity: DirectOpenTargetIdentity;
  /**
   * How `open --relaunch` restarts a running application. `true`: the binding closes it before the
   * open, for owners whose native open does not replace a running application. `false`: the
   * interactor's open receives `terminateRunningApp` and owns the restart.
   */
  closeBeforeRelaunch: boolean;
  /**
   * Reads which bundle holds the foreground before the dispatch, or `undefined` when no read
   * answers. Owners whose native launch of an already-foreground app is a passthrough wire their
   * platform's read here, so the open can say that it re-activated instead of restarted. The read
   * is advisory: its failure never fails the open it informs. The read receives the request's
   * deadline beside the signal, so the owner can bound its device read by the budget the open has
   * left instead of its own fixed one (#4860 follow-up).
   */
  readForegroundBundle?: (
    signal: AbortSignal,
    requestDeadlineAtMs: number | undefined,
  ) => Promise<string | undefined>;
  /** Port reverse is the one non-direct operation a provider owner may still implement. */
  configureProviderPortReverse?: ApplicationLifecycleRuntimeOperations['configureProviderPortReverse'];
}>;

/**
 * The lifecycle binding for an owner whose open and close are a single dispatch through its bound
 * interactor: no readiness phase, no runner, and only the hints admitted for this open. Owners with
 * native sequencing of their own (Apple, Android) build their operations directly instead.
 */
export function bindDirectApplicationLifecycle(
  params: DirectApplicationLifecycleParams,
): ApplicationLifecycleRuntimeOperations {
  const { binding } = params;
  const unavailable = async (): Promise<never> => {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `This lifecycle operation is unavailable for ${params.owner}.`,
    );
  };
  return Object.freeze({
    resolveOpenTarget: async (input) => resolveDirectOpenTarget(params.openTargetIdentity, input),
    prepareApplicationOpen: async () => undefined,
    openApplication: async (input) => await openDirectApplication(params, input),
    applyRuntimeHints: unavailable,
    clearRuntimeHints: unavailable,
    closeApplication: async (input) => {
      await invokeApplicationClose({
        device: binding.device,
        interactor: await binding.resolveInteractor(input.execution, input.appBundleId),
        positionals: input.positionals,
      });
    },
    finalizeApplicationClose: async () => ({}),
    prepareAppleRunner: unavailable,
    configureProviderPortReverse: params.configureProviderPortReverse ?? unavailable,
  });
}

async function openDirectApplication(
  params: DirectApplicationLifecycleParams,
  input: OpenApplicationInput,
): Promise<OpenApplicationOutcome> {
  const { binding } = params;
  const interactor = await binding.resolveInteractor(input.execution, input.appBundleId);
  const alreadyForeground = await resolveAlreadyForeground(params, input);
  if (params.closeBeforeRelaunch && input.relaunch && input.target !== undefined) {
    await invokeApplicationClose({
      device: binding.device,
      interactor,
      positionals: [input.appBundleId ?? input.target],
    });
  }
  if (input.runtimeHints) {
    await input.runtimeHints.apply({ appId: input.appBundleId, values: input.runtimeHints.values });
  }
  await invokeApplicationOpen({
    device: binding.device,
    interactor,
    positionals: input.positionals,
    appBundleId: input.appBundleId,
    execution: input.execution,
    ...(params.closeBeforeRelaunch ? {} : { terminateRunningApp: input.relaunch }),
  });
  const followUpUrl = followUpRuntimeLaunchUrl(input);
  if (followUpUrl) {
    await invokeApplicationOpen({
      device: binding.device,
      interactor,
      positionals: [followUpUrl],
      appBundleId: input.appBundleId,
      execution: {
        ...input.execution,
        clearAppState: undefined,
        launchConsole: undefined,
        launchArgs: undefined,
      },
    });
  }
  if (input.urlHandlerUnknown) return { timing: {}, urlHandlerUnknown: true };
  return {
    appBundleId: input.appBundleId,
    timing: {},
    ...(alreadyForeground ? { alreadyForeground: true as const } : {}),
  };
}

/** The plain app target a foreground read can compare against, when the open has one. */
function probeableOpenTarget(input: OpenApplicationInput): string | undefined {
  // An open that stops or replaces the running app re-activates nothing: --clear-app-state
  // force-stops and cleans first, and --activity can start a different ability than the one
  // running, so the read has no same-app fact to compare (#4860 review).
  if (input.execution.clearAppState || input.execution.activity) return undefined;
  if (input.positionals.length !== 1) return undefined;
  const target = input.positionals[0];
  return target !== undefined && !isDeepLinkTarget(target) ? target : undefined;
}

/**
 * Whether the open's app target already held the foreground, read before the dispatch through the
 * owner's probe. Only a plain app target answers: a relaunch intends a restart, --clear-app-state
 * and --activity can each replace the running app, and a URL pair or a deep link has no foreground
 * fact to compare. A read that fails or names another app claims nothing, so it cannot fail the
 * open.
 */
async function resolveAlreadyForeground(
  params: DirectApplicationLifecycleParams,
  input: OpenApplicationInput,
): Promise<boolean> {
  const { readForegroundBundle, binding } = params;
  if (!readForegroundBundle || input.relaunch) return false;
  const target = probeableOpenTarget(input);
  if (!target) return false;
  try {
    return (
      (await readForegroundBundle(binding.signal, input.execution.requestDeadlineAtMs)) === target
    );
  } catch {
    return false;
  }
}

/**
 * Runs an open that sends more than once: a relaunch close, runtime hints, the launch, a follow-up
 * URL. A later step's `dispatched: 'no'` speaks for that step alone, so once an earlier one
 * completed the failure discloses `unknown`. The timing records which steps completed.
 */
export async function disclosingCompletedOpenSteps<Timing extends OpenApplicationTiming, Outcome>(
  timing: Timing,
  open: (timing: Timing) => Promise<Outcome>,
): Promise<Outcome> {
  try {
    return await open(timing);
  } catch (error) {
    if (!(error instanceof AppError) || error.details?.dispatched !== 'no') throw error;
    const completed = [
      timing.relaunchCloseDurationMs,
      timing.runtimeHintsDurationMs,
      timing.openDispatchDurationMs,
    ].filter((durationMs) => durationMs !== undefined).length;
    throw completed === 0 ? error : discloseDispatchAfterSteps(error, completed);
  }
}

export function followUpRuntimeLaunchUrl(input: OpenApplicationInput): string | undefined {
  const url = input.runtimeLaunchUrl?.trim();
  const target = input.positionals.length === 1 ? input.positionals[0]?.trim() : undefined;
  if (!url || !target || isDeepLinkTarget(target)) return undefined;
  return url;
}

function resolveDirectOpenTarget(
  identity: DirectOpenTargetIdentity,
  input: OpenTargetResolutionInput,
): OpenTargetResolution {
  const requested = input.target;
  if (identity === 'app-name') {
    return Object.freeze(requested === undefined ? {} : { appName: requested });
  }
  const candidate = requested?.trim();
  const url = isDeepLinkTarget(candidate ?? '');
  const appBundleId = candidate?.includes('.') && !url ? candidate : input.currentAppBundleId;
  return Object.freeze({
    ...(url ? { urlHandlerUnknown: true as const } : {}),
    ...(appBundleId === undefined ? {} : { appBundleId }),
    ...(requested === undefined ? {} : { appName: requested }),
  });
}

/** Canonical direct close semantics, independent of legacy command dispatch. */
export async function invokeApplicationClose(
  params: Readonly<{
    device: DeviceInfo;
    interactor: Interactor;
    positionals: readonly string[];
  }>,
): Promise<void> {
  const { device, interactor, positionals } = params;
  const app = positionals[0];
  if (!app) {
    if (device.platform === 'web') await interactor.close('');
    return;
  }
  await interactor.close(app);
}

/**
 * The lifecycle binding of an owner whose interactor drives open and close directly: resolve the
 * local interactor for the device, then dispatch through {@link bindDirectApplicationLifecycle}.
 */
export function bindLocalDirectApplicationLifecycle(
  params: Readonly<{
    owner: string;
    openTargetIdentity: DirectOpenTargetIdentity;
    host: Readonly<{ resolve: LocalApplicationLifecycleInteractorResolver }>;
    device: DeviceInfo;
    signal: AbortSignal;
    readForegroundBundle?: DirectApplicationLifecycleParams['readForegroundBundle'];
  }>,
): ApplicationLifecycleRuntimeOperations {
  return bindDirectApplicationLifecycle({
    owner: params.owner,
    openTargetIdentity: params.openTargetIdentity,
    // No local direct owner (Linux, web, HarmonyOS, Vega) replaces a running app on open.
    closeBeforeRelaunch: true,
    readForegroundBundle: params.readForegroundBundle,
    binding: bindLocalApplicationLifecycleInteractor({
      device: params.device,
      signal: params.signal,
      resolveInteractor: params.host.resolve,
    }),
  });
}
