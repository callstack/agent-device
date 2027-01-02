import {
  type ApplicationLifecycleRuntimeOperations,
  type OpenApplicationInput,
  type OpenApplicationOutcome,
  type OpenApplicationTiming,
} from '@agent-device/contracts/application-lifecycle-runtime';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  bindLocalApplicationLifecycleInteractor,
  followUpRuntimeLaunchUrl,
  invokeApplicationClose,
  invokeApplicationOpen,
} from '@agent-device/contracts/application-lifecycle-interaction';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import { withFailureReason, withRequiredAdbDevice } from './adb-failure.ts';
import { observeAndroidLaunch } from './launch-observation.ts';
import { confirmAndroidDeviceOnline, ensureAndroidReady } from './readiness/runtime.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import { openScope } from '@agent-device/host-kit/retry';
import { AppError, createRequestDeadlineError } from '@agent-device/kernel/errors';

/** The Android package receives only the ports its lifecycle binding consumes. */
type AndroidLifecycleHost = Pick<
  PlatformRuntimeHost,
  | 'androidApplications'
  | 'clock'
  | 'commands'
  | 'deviceReadiness'
  | 'deviceShutdown'
  | 'localInteractors'
  | 'toolchains'
>;

type MutableOpenTiming = {
  -readonly [Key in keyof OpenApplicationOutcome['timing']]: OpenApplicationOutcome['timing'][Key];
};

type AndroidLifecycleParams = Readonly<{
  host: AndroidLifecycleHost;
  device: DeviceInfo;
  signal: AbortSignal;
}>;

/** Android owns lifecycle sequencing, including local adb-backed hints and durable test-IME state. */
export function bindAndroidApplicationLifecycle(
  params: AndroidLifecycleParams,
): ApplicationLifecycleRuntimeOperations {
  const { host, device, signal } = params;
  const binding = bindLocalApplicationLifecycleInteractor({
    device,
    signal,
    resolveInteractor: host.localInteractors.resolve,
  });
  return Object.freeze({
    resolveOpenTarget: async (input) =>
      await host.androidApplications.resolveOpenTarget(device, input),
    prepareApplicationOpen: async (input) => {
      if (!input.hasExistingSession && device.booted === true) {
        await confirmAndroidDeviceOnline(host, device, input.execution.startupDeadlineAtMs, signal);
      } else {
        await ensureAndroidReady(
          host,
          device,
          { headless: false, deadlineAtMs: input.execution.startupDeadlineAtMs },
          signal,
        );
      }
      return {
        startMetroForward: async (port: number) =>
          (await import('./metro-forward.ts')).forwardAndroidMetro(device, port),
      };
    },
    openApplication: async (input) => await openAndroidApplication(host, binding, input),
    applyRuntimeHints: async (input) =>
      await host.androidApplications.applyRuntimeHints(device, input),
    clearRuntimeHints: async (input) =>
      await host.androidApplications.clearRuntimeHints(device, input),
    closeApplication: async (input) => {
      if (input.ensureReady) {
        await ensureAndroidReady(host, device, { headless: false }, signal);
      }
      if (input.mode === 'kill') {
        const [target] = input.positionals;
        if (!target) throw new AppError('INVALID_ARGS', 'Kill requires an app target');
        const { killAndroidApp } = await import('./app-lifecycle.ts');
        await killAndroidApp(device, target);
        return;
      }
      await invokeApplicationClose({
        device,
        interactor: await binding.resolveInteractor(input.execution, input.appBundleId),
        positionals: input.positionals,
      });
    },
    finalizeApplicationClose: async (input) => {
      // The restore absorbs the settings-provider flush window before an emulator kill starts
      // (#3318); it must not run concurrently with the shutdown.
      await host.androidApplications.restoreTestIme(device, {
        stateDir: input.stateDir,
        shutdownTarget: input.shutdownTarget === true && device.kind === 'emulator',
        signal,
      });
      const shutdown =
        input.shutdownTarget && device.kind === 'emulator'
          ? await host.deviceShutdown.android.shutdownTarget(device, signal)
          : undefined;
      return shutdown === undefined ? {} : { shutdown };
    },
    prepareAppleRunner: unavailable,
    configureProviderPortReverse: unavailable,
  });
}

async function openAndroidApplication(
  host: AndroidLifecycleHost,
  binding: ReturnType<typeof bindLocalApplicationLifecycleInteractor>,
  input: OpenApplicationInput,
): Promise<OpenApplicationOutcome> {
  // A transport result deadline need not have a daemon execution timer. Bind each
  // launch to that same absolute deadline, leaving post-launch observation alone.
  async function dispatch<T>(
    execution: OpenApplicationInput['execution'],
    run: (interactor: Interactor) => Promise<T>,
  ): Promise<T> {
    binding.signal.throwIfAborted();
    const deadline = execution.requestDeadlineAtMs;
    if (deadline === undefined)
      return await run(await binding.resolveInteractor(execution, input.appBundleId));
    const scope = openScope(binding.signal, {
      maxMs: deadline - Date.now(),
      expired: () => createRequestDeadlineError(),
    });
    try {
      const interactor = await scope.commit(() =>
        bindLocalApplicationLifecycleInteractor({
          device: binding.device,
          signal: scope.signal,
          resolveInteractor: host.localInteractors.resolve,
        }).resolveInteractor(execution, input.appBundleId),
      );
      const result = await scope.commit(() => run(interactor));
      return scope.commit(() => result);
    } catch (error) {
      // Preserve a helper's dispatch evidence even if cancellation won the race.
      if (error instanceof AppError && error.details?.dispatched) throw error;
      scope.signal.throwIfAborted();
      throw error;
    } finally {
      scope.close();
    }
  }

  if (input.runtimeHints) {
    const { prepareAndroidMetro } = await import('./metro-forward.ts');
    input = await prepareAndroidMetro(binding.device, input);
  }
  const timing: MutableOpenTiming = {};
  const relaunching = input.relaunch && Boolean(input.target);
  const relaunchOwner = relaunching ? input.appBundleId : undefined;
  if (relaunchOwner) {
    const closeStartedAtMs = Date.now();
    await withRequiredAdbDevice(binding.device.id, () =>
      dispatch(input.execution, (interactor) =>
        invokeApplicationClose({
          device: binding.device,
          interactor,
          positionals: [relaunchOwner],
        }),
      ),
    ).catch(async (error: unknown) => {
      const { ANDROID_APP_OPEN_REASONS } = await import('./app-lifecycle.ts');
      const { reason } = ANDROID_APP_OPEN_REASONS.appLaunchFailed;
      throw withFailureReason(error, reason, 'relaunch-close');
    });
    timing.relaunchCloseDurationMs = elapsed(closeStartedAtMs);
  }
  const runtimeHints = input.runtimeHints;
  if (runtimeHints) {
    const hintsStartedAtMs = Date.now();
    await runtimeHints.apply({ appId: input.appBundleId, values: runtimeHints.values });
    timing.runtimeHintsDurationMs = elapsed(hintsStartedAtMs);
  }
  const launchedAtMs = performance.now();
  const openStartedAtMs = Date.now();
  const launch = await dispatch(input.execution, (interactor) =>
    invokeApplicationOpen({
      device: binding.device,
      interactor,
      positionals: input.positionals,
      appBundleId: input.appBundleId,
      execution: input.execution,
      terminateRunningApp: relaunching && !relaunchOwner,
    }),
  );
  timing.openDispatchDurationMs = elapsed(openStartedAtMs);
  if (input.enableTestIme) {
    // Only a failed durable-record fence rejects here; the tool reports an unobtainable helper as
    // a warning so the open falls back to the ordinary text-entry path.
    await host.androidApplications.activateTestIme(binding.device, {
      stateDir: input.stateDir,
    });
  }
  if (launch?.endedBy === 'crash-dialog') {
    // The crashed process still exists but answers nothing, so no later step may ask it.
    return {
      appBundleId: launch.launchedAppBundleId,
      endedBy: launch.endedBy,
      ...(launch.otherLauncherActivities
        ? { otherLauncherActivities: launch.otherLauncherActivities }
        : {}),
      timing: { ...timing, postOpenObservation: 'unobservable' },
    };
  }
  const runtimeLaunchUrl = followUpRuntimeLaunchUrl(input);
  if (runtimeLaunchUrl) {
    const launchUrlStartedAtMs = Date.now();
    const execution = {
      ...input.execution,
      clearAppState: undefined,
      launchConsole: undefined,
      launchArgs: undefined,
    };
    await dispatch(execution, (interactor) =>
      invokeApplicationOpen({
        device: binding.device,
        interactor,
        positionals: [runtimeLaunchUrl],
        appBundleId: input.appBundleId,
        execution,
      }),
    );
    timing.launchUrlDurationMs = elapsed(launchUrlStartedAtMs);
  } else {
    timing.launchUrlDurationMs = 0;
  }
  const appBundleId = await host.androidApplications.inferOpenedAppBundleId(
    binding.device,
    input.target,
    input.appBundleId,
    launch?.launchedAppBundleId,
  );
  if (appBundleId) {
    await host.androidApplications.resetFramePerfStats(binding.device, appBundleId);
  }
  const settleStartedAtMs = Date.now();
  Object.assign(timing, await observeOpenedApp(binding, input, appBundleId));
  timing.postOpenSettleDurationMs = elapsed(settleStartedAtMs);
  // Only a launch that `am` reports for this app and the current user tells how the app ended.
  const launchedApp =
    launch?.launchedAppBundleId === appBundleId &&
    !input.execution.launchArgs?.some((arg) => arg.startsWith('--user'));
  return {
    appBundleId,
    launchedAtMs: launchedApp ? launchedAtMs : undefined,
    ...(launch?.otherLauncherActivities
      ? { otherLauncherActivities: launch.otherLauncherActivities }
      : {}),
    timing,
  };
}

/** A URL or deep-link open has no launched app of its own to observe, so it reports nothing. */
async function observeOpenedApp(
  binding: ReturnType<typeof bindLocalApplicationLifecycleInteractor>,
  input: OpenApplicationInput,
  appBundleId: string | undefined,
): Promise<Pick<OpenApplicationTiming, 'postOpenObservation' | 'postOpenObservationFailure'>> {
  if (!input.target || isDeepLinkTarget(input.target)) return {};
  if (!appBundleId) return { postOpenObservation: 'app-unidentified' };
  const launch = await observeAndroidLaunch(
    await binding.resolveInteractor(input.execution, appBundleId),
    appBundleId,
    { signal: binding.signal, keepHost: input.captureFollows },
  );
  return launch.observation === 'probe-failed'
    ? { postOpenObservation: 'probe-failed', postOpenObservationFailure: launch.failure }
    : { postOpenObservation: launch.observation };
}

function elapsed(startedAtMs: number): number {
  return Math.max(0, Date.now() - startedAtMs);
}

async function unavailable(): Promise<never> {
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'This lifecycle operation is unavailable for Android.',
  );
}
