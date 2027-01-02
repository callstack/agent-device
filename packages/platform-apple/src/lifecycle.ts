import { emitDiagnostic, withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import {
  type ApplicationLifecycleRuntimeOperations,
  type AppleRunnerSessionPrewarmOptions,
  type CloseApplicationFinalizationInput,
  type CloseApplicationInput,
  type OpenApplicationInput,
  type OpenApplicationOutcome,
  type PrepareAppleRunnerInput,
  type PrepareAppleRunnerResult,
} from '@agent-device/contracts/application-lifecycle-runtime';
import type { ApplicationLaunchReport } from '@agent-device/contracts/interactor-types';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  bindLocalApplicationLifecycleInteractor,
  invokeApplicationClose,
  invokeApplicationOpen,
} from '@agent-device/contracts/application-lifecycle-interaction';
import { isDeepLinkTarget, isWebUrl } from '@agent-device/contracts/command';
import { hasSimulatorBridge } from './snapshot-observability.ts';
import { ensureAppleReady, type AppleReadinessOptions } from './readiness/runtime.ts';
import {
  NATIVE_ONLY_PREWARM_POLICY,
  resolveRunnerPrewarmPolicy,
  settleAppleOpen,
  type MutableOpenTiming,
  releaseSpeculativeRunner,
} from './open-policy.ts';
import type { LaunchObservationPort } from './snapshot-observability.ts';
import { isNativeOnlyIosSimulator } from './simulator-native-only.ts';
import type { LaunchConfirmationAttempt, LaunchConfirmationTarget } from './launch-confirmation.ts';
import {
  isApplePlatform,
  isHandheldAppleSimulator,
  isIosFamily,
  isTvOsDevice,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { isCoreDeviceHandheld } from '@agent-device/kernel/device-physical';
import { AppError } from '@agent-device/kernel/errors';

const POST_CLOSE_SETTLE_MS = 300;

let launchConfirmationModule: Promise<typeof import('./launch-confirmation.ts')> | undefined;
const loadLaunchConfirmation = () =>
  (launchConfirmationModule ??= import('./launch-confirmation.ts'));
let expoDevClientLaunchModule: Promise<typeof import('./expo-dev-client-launch.ts')> | undefined;
const loadExpoDevClientLaunch = () =>
  (expoDevClientLaunchModule ??= import('./expo-dev-client-launch.ts'));

/** The Apple package receives only the lazy tools and readiness ports it owns. */
type AppleLifecycleHost = Pick<
  PlatformRuntimeHost,
  | 'appleApplications'
  | 'appleTools'
  | 'clock'
  | 'commands'
  | 'deviceReadiness'
  | 'deviceShutdown'
  | 'localInteractors'
>;

type AppleLifecycleParams = Readonly<{
  host: AppleLifecycleHost;
  device: DeviceInfo;
  signal: AbortSignal;
  /** The Simulator bridge's launch observation, when the runtime binds one (local Simulators). */
  observation?: LaunchObservationPort;
  prewarmDisplay?: (device: DeviceInfo) => void;
}>;

type AppleLifecycleServices = Pick<
  PlatformRuntimeHost,
  'appleApplications' | 'clock' | 'localInteractors'
> & {
  ensureReady(
    device: DeviceInfo,
    signal: AbortSignal,
    options?: AppleReadinessOptions,
  ): Promise<DeviceInfo>;
  shutdownTarget: PlatformRuntimeHost['deviceShutdown']['apple']['shutdownTarget'];
  resolveDevClientLaunchUrl(
    device: DeviceInfo,
    input: OpenApplicationInput,
  ): Promise<string | undefined>;
  runnerFreeObservation: boolean;
  /** This daemon drives the device without XCTest, so nothing here may start or ask a runner. */
  nativeOnly: boolean;
};

/** Local host tools supply the same lifecycle sequencing used by forwarded Apple runners. */
export function bindAppleApplicationLifecycle(
  params: AppleLifecycleParams,
): ApplicationLifecycleRuntimeOperations {
  return bindAppleApplicationLifecycleWithServices({
    ...params,
    host: {
      ...params.host,
      ensureReady: (device, signal, options) =>
        ensureAppleReady(params.host, device, signal, options),
      shutdownTarget: (...args) => params.host.deviceShutdown.apple.shutdownTarget(...args),
      resolveDevClientLaunchUrl: async (device, input) =>
        await (await loadExpoDevClientLaunch()).resolveExpoDevClientLaunchUrl(device, input),
      runnerFreeObservation: hasSimulatorBridge(params.device),
      nativeOnly: isNativeOnlyIosSimulator(params.device),
    },
  });
}

/** Apple owns open, prewarm, relaunch and close ordering independently of host access. */
export function bindAppleApplicationLifecycleWithServices(
  params: Omit<AppleLifecycleParams, 'host'> & { host: AppleLifecycleServices },
): ApplicationLifecycleRuntimeOperations {
  const bindInteractor = (device: DeviceInfo) =>
    bindLocalApplicationLifecycleInteractor({
      device,
      signal: params.signal,
      resolveInteractor: params.host.localInteractors.resolve,
    });
  let device = params.device;
  let binding = bindInteractor(device);
  const adoptReadiedDevice = (readied: DeviceInfo) => {
    device = readied;
    binding = bindInteractor(readied);
  };
  return Object.freeze({
    resolveOpenTarget: async (input) =>
      await params.host.appleApplications.resolveOpenTarget(device, input),
    prepareApplicationOpen: async (input) => {
      const readied = await params.host.ensureReady(device, params.signal, {
        deadlineAtMs: input.execution.startupDeadlineAtMs,
        onColdBootStart: input.prewarmRunnerOnColdBoot
          ? () => {
              void params.host.appleApplications
                .prewarmRunnerCache(device, input.execution, params.signal)
                .catch(() => {});
            }
          : undefined,
        // #4791: this is the boot step `open` owns, so its answer is what the session records as boot
        // ownership. Readiness always answers it, whether or not the caller asked.
        onSimulatorBoot: input.onBootPerformance,
      });
      adoptReadiedDevice(readied);
    },
    openApplication: async (input) => {
      const result = await openAppleApplication(params.host, binding, input, params.observation);
      params.prewarmDisplay?.(device);
      return result;
    },
    applyRuntimeHints: async (input) =>
      await params.host.appleApplications.applyRuntimeHints(device, input),
    clearRuntimeHints: async (input) =>
      await params.host.appleApplications.clearRuntimeHints(device, input),
    closeApplication: async (input) => {
      if (input.ensureReady) {
        adoptReadiedDevice(await params.host.ensureReady(device, params.signal));
      }
      await closeAppleApplication(params.host, binding, input);
    },
    finalizeApplicationClose: async (input) =>
      await finalizeAppleApplicationClose(params.host, device, params.signal, input),
    prepareAppleRunner: async (input) => {
      const result = await prepareAppleRunner(params.host, device, params.signal, input);
      adoptReadiedDevice(result.readied);
      return result.prepared;
    },
    configureProviderPortReverse: unavailable,
  });
}

type BoundAppleInteractor = ReturnType<typeof bindLocalApplicationLifecycleInteractor>;

async function openAppleApplication(
  host: AppleLifecycleServices,
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  observation: LaunchObservationPort | undefined,
): Promise<OpenApplicationOutcome> {
  const timing: MutableOpenTiming = {};
  if (isIosFamily(binding.device) && input.surface === 'springboard') {
    const startedAtMs = Date.now();
    await invokeApplicationOpen({
      device: binding.device,
      interactor: await binding.resolveInteractor(input.execution, undefined),
      positionals: [],
      execution: input.execution,
    });
    timing.openDispatchDurationMs = elapsed(startedAtMs);
    return { timing };
  }
  const localIosSimulator = isIosSimulator(binding.device);
  const runner = createRunnerPrewarm(host, binding, input, timing);
  const policy = host.nativeOnly
    ? NATIVE_ONLY_PREWARM_POLICY
    : resolveRunnerPrewarmPolicy(binding.device, input, host.runnerFreeObservation);
  if (policy.runnerDemand) timing.runnerDemand = policy.runnerDemand;
  releaseSpeculativeRunner(host, binding, input, policy);
  const { shouldPrewarmRunner } = policy;
  const retainRunnerForRelaunch = shouldRetainRunnerForRelaunch(
    binding.device,
    input,
    localIosSimulator,
  );
  if (localIosSimulator && shouldPrewarmRunner && !input.prewarmRunnerBeforeOpen) runner.schedule();
  try {
    await closeAppleApplicationForRelaunch(
      host,
      binding,
      input,
      localIosSimulator,
      retainRunnerForRelaunch,
      timing,
    );
    const devClientLaunchUrl = await applyAppleOpenRuntimeHints(
      host,
      binding,
      input,
      localIosSimulator,
      timing,
    );
    const launch = openLaunchPlan(
      binding.device,
      devClientLaunchUrl ? { ...input, runtimeLaunchUrl: devClientLaunchUrl } : input,
      localIosSimulator,
    );
    await prewarmAppleRunnerBeforeOpen(runner, shouldPrewarmRunner, input.prewarmRunnerBeforeOpen);
    const runnerTargetPredatesOpen = runner.wasAwaited();
    const launched = await dispatchAppleOpen(binding, input, launch, localIosSimulator, timing);
    await finishAppleRunnerPrewarm(runner, shouldPrewarmRunner, policy.awaitPrewarmAfterOpen);
    await notifyAppleRunnerRelaunch(
      host,
      binding,
      input,
      localIosSimulator,
      runnerTargetPredatesOpen,
      retainRunnerForRelaunch,
    );
    const launchConfirmationReport = await settleAppleOpen(
      host,
      binding,
      input,
      localIosSimulator,
      {
        observation,
        confirmationExpected: confirmationExpectation(binding, launch),
        ...(host.nativeOnly
          ? { confirmationUnreadable: launch.confirmation !== undefined }
          : {
              answerConfirmation: confirmationAnswer(binding, input, launch),
              redispatchLaunchUrl: confirmationRedispatch(binding, input, launch),
            }),
      },
      timing,
    );
    return {
      appBundleId: input.appBundleId,
      launchedPid: isHandheldAppleSimulator(binding.device) ? launched?.launchedPid : undefined,
      timing,
      ...(launchConfirmationReport ?? {}),
    };
  } catch (error) {
    if (retainRunnerForRelaunch) {
      await host.appleApplications.stopRunnerSession(binding.device.id).catch(() => {});
    }
    throw error;
  }
}

async function closeAppleApplicationForRelaunch(
  host: AppleLifecycleServices,
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  localIosSimulator: boolean,
  retainRunnerForRelaunch: boolean,
  timing: MutableOpenTiming,
): Promise<void> {
  if (!shouldCloseForAppleRelaunch(input, localIosSimulator) || !input.target) return;
  const startedAtMs = Date.now();
  if (isApplePlatform(binding.device.platform) && !localIosSimulator && !retainRunnerForRelaunch) {
    await host.appleApplications.stopRunnerSession(binding.device.id);
  }
  await invokeApplicationClose({
    device: binding.device,
    interactor: await binding.resolveInteractor(input.execution, input.appBundleId),
    positionals: [input.appBundleId ?? input.target],
  });
  if (localIosSimulator) await host.clock.sleep(POST_CLOSE_SETTLE_MS, binding.signal);
  timing.relaunchCloseDurationMs = elapsed(startedAtMs);
}

async function applyAppleOpenRuntimeHints(
  host: AppleLifecycleServices,
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  localIosSimulator: boolean,
  timing: MutableOpenTiming,
): Promise<string | undefined> {
  const runtimeHints = input.runtimeHints;
  if (!runtimeHints) return undefined;
  const startedAtMs = Date.now();
  const devClientLaunchUrl = localIosSimulator
    ? await host.resolveDevClientLaunchUrl(binding.device, input)
    : undefined;
  if (!devClientLaunchUrl) {
    await runtimeHints.apply({ appId: input.appBundleId, values: runtimeHints.values });
  }
  timing.runtimeHintsDurationMs = elapsed(startedAtMs);
  return devClientLaunchUrl;
}

async function prewarmAppleRunnerBeforeOpen(
  runner: RunnerPrewarm,
  shouldPrewarmRunner: boolean,
  prewarmBeforeOpen: boolean,
): Promise<void> {
  if (!shouldPrewarmRunner || !prewarmBeforeOpen) return;
  runner.schedule(true);
  await runner.wait();
}

async function dispatchAppleOpen(
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  launch: AppleLaunchPlan,
  localIosSimulator: boolean,
  timing: MutableOpenTiming,
): Promise<ApplicationLaunchReport | void> {
  const startedAtMs = Date.now();
  const launched = await invokeApplicationOpen({
    device: binding.device,
    interactor: await binding.resolveInteractor(input.execution, input.appBundleId),
    positionals: launch.positionals,
    appBundleId: input.appBundleId,
    execution: input.execution,
    ...(localIosSimulator && input.relaunch && !input.execution.clearAppState
      ? { terminateRunningApp: true }
      : {}),
  });
  timing.openDispatchDurationMs = elapsed(startedAtMs);
  await dispatchAppleLaunchUrl(binding, input, launch.followUpUrl, timing);
  return launched;
}

async function dispatchAppleLaunchUrl(
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  followUpUrl: string | undefined,
  timing: MutableOpenTiming,
): Promise<void> {
  if (!followUpUrl) {
    timing.launchUrlDurationMs = 0;
    return;
  }
  const startedAtMs = Date.now();
  await openLaunchUrl(binding, input, followUpUrl);
  timing.launchUrlDurationMs = elapsed(startedAtMs);
}

/** Hands one URL to the device on its own, whatever the open's launch sequencing was. */
async function openLaunchUrl(
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  url: string,
): Promise<void> {
  const execution = {
    ...input.execution,
    clearAppState: undefined,
    launchConsole: undefined,
    launchArgs: undefined,
  };
  await invokeApplicationOpen({
    device: binding.device,
    interactor: await binding.resolveInteractor(execution, input.appBundleId),
    positionals: [url],
    appBundleId: input.appBundleId,
    execution,
  });
}

/**
 * How the settle answers a launch confirmation, present only when the launch handed SpringBoard a
 * custom-scheme URL it may hold for the session app. The settle spends it on any launch the host AX
 * bridge cannot read as up: a system surface over the app, or a target discovery that never
 * answered.
 */
function confirmationAnswer(
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  { confirmation }: AppleLaunchPlan,
): (() => Promise<LaunchConfirmationAttempt>) | undefined {
  if (!confirmation) return undefined;
  return async () => {
    const { answerSimulatorLaunchConfirmation } = await loadLaunchConfirmation();
    return await answerSimulatorLaunchConfirmation(
      binding.device,
      confirmation,
      binding.resolveInteractor(input.execution, confirmation.appBundleId),
      binding.signal,
      input.execution.requestDeadlineAtMs,
    );
  };
}

/** Whether iOS still has to ask before it opens this launch's URL, for a URL it may hold. */
function confirmationExpectation(
  binding: BoundAppleInteractor,
  { confirmation }: AppleLaunchPlan,
): (() => Promise<boolean>) | undefined {
  if (!confirmation) return undefined;
  return async () =>
    await (
      await loadLaunchConfirmation()
    ).expectsLaunchConfirmation(binding.device, confirmation, binding.signal);
}

/**
 * Hands a confirmable launch URL to the device again. Only the settle calls it, and only once the
 * bridge proves no process is running: an accept that died with the runner session that raised it
 * leaves SpringBoard holding an URL whose answer is gone, and the device drops an URL it never
 * delivered. Both are answered by the same `simctl openurl` the open already used.
 */
function confirmationRedispatch(
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  { confirmation }: AppleLaunchPlan,
): (() => Promise<void>) | undefined {
  if (!confirmation) return undefined;
  return async () => {
    await openLaunchUrl(binding, input, confirmation.url);
  };
}

async function finishAppleRunnerPrewarm(
  runner: RunnerPrewarm,
  shouldPrewarmRunner: boolean,
  relaunch: boolean,
): Promise<void> {
  if (shouldPrewarmRunner && !runner.wasScheduled()) runner.schedule();
  if (relaunch) await runner.wait();
  else runner.recordUnawaited();
}

/** A CoreDevice runner kept warm by the last `close` still holds the app process that close ended. */
function reopensAfterRunnerRetainingClose(
  device: DeviceInfo,
  input: OpenApplicationInput,
): boolean {
  return isCoreDeviceHandheld(device) && !input.hasExistingSession;
}

async function notifyAppleRunnerRelaunch(
  host: AppleLifecycleServices,
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  localIosSimulator: boolean,
  runnerTargetPredatesOpen: boolean,
  retainRunnerForRelaunch: boolean,
): Promise<void> {
  const reopensAfterClose = reopensAfterRunnerRetainingClose(binding.device, input);
  if (
    !isIosFamily(binding.device) ||
    (!localIosSimulator && !retainRunnerForRelaunch && !reopensAfterClose) ||
    (!input.relaunch && !runnerTargetPredatesOpen && !reopensAfterClose)
  ) {
    return;
  }
  // Only a runner that is already alive can hold a stale cached target. A starting runner has
  // none, and asking it would await its startup; a fresh one re-resolves the target on first use.
  // A prewarm awaited before the open proved liveness already.
  if (
    !runnerTargetPredatesOpen &&
    !(await host.appleApplications.hasLiveRunnerSession(binding.device, input.execution))
  ) {
    return;
  }
  await host.appleApplications.notifyRunnerAppRelaunched(
    binding.device,
    input.execution,
    binding.signal,
  );
}

function shouldCloseForAppleRelaunch(
  input: OpenApplicationInput,
  localIosSimulator: boolean,
): boolean {
  return (
    Boolean(input.relaunch && input.target) &&
    !(localIosSimulator && !input.execution.clearAppState)
  );
}

function shouldRetainRunnerForRelaunch(
  device: DeviceInfo,
  input: OpenApplicationInput,
  localIosSimulator: boolean,
): boolean {
  return (
    device.kind === 'device' &&
    (device.appleOs === 'ios' || isCoreDeviceHandheld(device)) &&
    shouldCloseForAppleRelaunch(input, localIosSimulator)
  );
}

async function closeAppleApplication(
  host: AppleLifecycleServices,
  binding: BoundAppleInteractor,
  input: CloseApplicationInput,
): Promise<void> {
  // A close that ends the session finalizes next, where a CoreDevice runner is retained or stopped.
  const finalizationOwnsRunner = input.endingSession && isCoreDeviceHandheld(binding.device);
  if (
    isApplePlatform(binding.device.platform) &&
    !isIosSimulator(binding.device) &&
    !finalizationOwnsRunner
  ) {
    await host.appleApplications.stopRunnerSession(binding.device.id);
  }
  await invokeApplicationClose({
    device: binding.device,
    interactor: await binding.resolveInteractor(input.execution, input.appBundleId),
    positionals: input.positionals,
  });
  if (isIosSimulator(binding.device)) await host.clock.sleep(POST_CLOSE_SETTLE_MS, binding.signal);
}

async function finalizeAppleApplicationClose(
  host: AppleLifecycleServices,
  device: DeviceInfo,
  signal: AbortSignal,
  input: CloseApplicationFinalizationInput,
) {
  if (input.daemonShutdown) {
    await host.appleApplications.dismissCloseAlerts(device, input).catch(() => {});
  } else {
    // The runner module owns the retain-vs-stop decision: it keeps warm reuse for an idle runner and
    // stops one whose last exchange reported main-thread work still draining, so `close` never pools
    // a stalled process back out to the next `open` (#2552). Awaited so the lease is released first.
    await host.appleApplications.releaseRunnerOnClose(device.id, { retain: input.retainRunner });
    await host.appleApplications.dismissCloseAlerts(device, input).catch(() => {});
  }
  const shutdown =
    input.shutdownTarget && isIosSimulator(device)
      ? await host.shutdownTarget(device, signal)
      : undefined;
  return shutdown === undefined ? {} : { shutdown };
}

async function prepareAppleRunner(
  host: AppleLifecycleServices,
  device: DeviceInfo,
  signal: AbortSignal,
  input: PrepareAppleRunnerInput,
): Promise<Readonly<{ readied: DeviceInfo; prepared: PrepareAppleRunnerResult }>> {
  // One budget covers the boot and the runner: a cold Simulator's boot spends part of it, and
  // the runner preparation gets what is left rather than the full budget again.
  const deadlineAtMs = Date.now() + input.timeoutMs;
  const traceStarted = performance.now();
  return await withDiagnosticTimer(
    'prepare_apple_runner',
    async () => {
      const readied = await host.ensureReady(device, signal, { deadlineAtMs });
      const timeoutMs = Math.max(1, deadlineAtMs - Date.now());
      emitDiagnostic({
        phase: 'prepare_apple_runner',
        durationMs: performance.now() - traceStarted,
        data: {
          event: 'runner_start',
          timeoutMs: input.timeoutMs,
          remainingMs: deadlineAtMs - Date.now(),
        },
      });
      const prepared = await host.appleApplications.prepareRunner(
        readied,
        { ...input, timeoutMs },
        signal,
      );
      return { readied, prepared };
    },
    () => ({ timeoutMs: input.timeoutMs, remainingMs: deadlineAtMs - Date.now() }),
    'readiness_start',
  );
}

type RunnerPrewarm = Readonly<{
  schedule(propagateError?: boolean): void;
  wait(): Promise<void>;
  wasAwaited(): boolean;
  wasScheduled(): boolean;
  recordUnawaited(): void;
}>;

function createRunnerPrewarm(
  host: AppleLifecycleServices,
  binding: BoundAppleInteractor,
  input: OpenApplicationInput,
  timing: MutableOpenTiming,
): RunnerPrewarm {
  let pending: Promise<void> | undefined;
  let awaited = false;
  const options: AppleRunnerSessionPrewarmOptions | undefined = isUnawaitedPhysicalIosOpen(
    binding.device,
    input,
  )
    ? { healthCheck: false }
    : undefined;
  return {
    schedule: (propagateError = false) => {
      if (pending) return;
      timing.runnerPrewarmKind = 'session';
      timing.runnerPrewarmScheduled = true;
      pending = options
        ? host.appleApplications.prewarmRunnerSession(
            binding.device,
            input.execution,
            binding.signal,
            propagateError,
            options,
          )
        : host.appleApplications.prewarmRunnerSession(
            binding.device,
            input.execution,
            binding.signal,
            propagateError,
          );
    },
    wait: async () => {
      if (!pending || awaited) return;
      awaited = true;
      const startedAtMs = Date.now();
      await pending;
      timing.runnerPrewarmWaited = true;
      timing.runnerPrewarmDurationMs = elapsed(startedAtMs);
    },
    wasAwaited: () => awaited,
    wasScheduled: () => pending !== undefined,
    recordUnawaited: () => {
      if (pending && !awaited) timing.runnerPrewarmWaited = false;
    },
  };
}

function isUnawaitedPhysicalIosOpen(device: DeviceInfo, input: OpenApplicationInput): boolean {
  return (
    device.kind === 'device' &&
    device.appleOs === 'ios' &&
    !input.hasExistingSession &&
    !input.relaunch &&
    !input.prewarmRunnerBeforeOpen
  );
}

/**
 * How the open dispatches its app and launch URL. `followUpUrl` is how the URL is dispatched;
 * `confirmation` is whether the shell may hold it, so a direct Simulator launch carries both.
 * `confirmation`: the custom-scheme launch URL a Simulator hands to its shell for the session
 * app, which may hold the launch behind an `Open in "<App>"?` confirmation — SpringBoard on an
 * iOS Simulator; on a tvOS Simulator the presenting shell is inferred, not verified (#4653). The
 * app comes from the caller: a named app with `--launch-url` or a URL positional, or for a bare
 * URL the app the session was already bound to. It is never resolved from the URL's scheme owner,
 * which is what the confirmation is checked against.
 */
type AppleLaunchPlan = Readonly<{
  positionals: readonly string[];
  followUpUrl?: string;
  confirmation?: LaunchConfirmationTarget;
}>;

function openLaunchPlan(
  device: DeviceInfo,
  input: OpenApplicationInput,
  foldLaunchUrl: boolean,
): AppleLaunchPlan {
  const url = input.runtimeLaunchUrl?.trim();
  const target = input.positionals.length === 1 ? input.positionals[0]?.trim() : undefined;
  if (!url || !target || isDeepLinkTarget(target)) {
    const confirmation = appDirectedUrlConfirmation(device, input);
    return { positionals: input.positionals, ...(confirmation ? { confirmation } : {}) };
  }
  const confirmation = confirmableLaunchUrl(device, input.appBundleId, url);
  const confirmable = confirmation ? { confirmation } : {};
  if (foldLaunchUrl && !isDirectAppLaunch(input)) {
    return { positionals: [target, url], ...confirmable };
  }
  return { positionals: input.positionals, followUpUrl: url, ...confirmable };
}

/** `open <app> <url>`, or `open <url>` on a session already bound to an app. */
function appDirectedUrlConfirmation(
  device: DeviceInfo,
  input: OpenApplicationInput,
): LaunchConfirmationTarget | undefined {
  const [first, second, ...rest] = input.positionals.map((positional) => positional.trim());
  if (!first || rest.length > 0) return undefined;
  if (second === undefined) {
    return isDeepLinkTarget(first)
      ? confirmableLaunchUrl(device, input.boundAppBundleId, first)
      : undefined;
  }
  return !isDeepLinkTarget(first) && isDeepLinkTarget(second)
    ? confirmableLaunchUrl(device, input.appBundleId, second)
    : undefined;
}

function confirmableLaunchUrl(
  device: DeviceInfo,
  appBundleId: string | undefined,
  url: string,
): LaunchConfirmationTarget | undefined {
  if (!isHandheldAppleSimulator(device) && !isTvOsSimulator(device)) return undefined;
  if (appBundleId === undefined || isWebUrl(url)) return undefined;
  return { url, appBundleId };
}

/**
 * The tvOS Simulator leaf. Its launches may be held behind the same launch confirmation as the
 * handheld Simulators' (#4653); the presenting shell there is inferred, not verified. Physical
 * tvOS and every other leaf keep the confirmation probe off.
 */
function isTvOsSimulator(device: DeviceInfo): boolean {
  return device.kind === 'simulator' && isTvOsDevice(device);
}

function isDirectAppLaunch(input: OpenApplicationInput): boolean {
  return (
    input.execution.clearAppState === true ||
    Boolean(input.execution.launchConsole?.trim()) ||
    Boolean(input.execution.launchArgs?.length)
  );
}

function isIosSimulator(device: DeviceInfo): boolean {
  return isIosFamily(device) && device.kind === 'simulator';
}

function elapsed(startedAtMs: number): number {
  return Math.max(0, Date.now() - startedAtMs);
}

async function unavailable(): Promise<never> {
  throw new AppError('UNSUPPORTED_OPERATION', 'This lifecycle operation is unavailable for Apple.');
}
