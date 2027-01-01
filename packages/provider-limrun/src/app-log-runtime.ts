import { setTimeout as sleep } from 'node:timers/promises';
import {
  bindProviderInteractionOperations,
  type ProviderAndroidInteractionFacts,
} from '@agent-device/capture-kit/provider-interaction';
import { createLimrunAndroidPerfOperations } from './android-perf-runtime.ts';
import type { LimrunAndroidPerfOperations } from './android-perf-runtime.ts';
import { createLimrunIosPerfOperations } from './ios-perf-runtime.ts';
import type { LimrunIosRunner } from './runtime-dependencies.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DestinationTunnelHAREntry } from '@limrun/api/destination-tunnel-har';
import type { AppsFilter, ProviderPortReverseOptions } from '@agent-device/contracts/device';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import { bindAdmittedProviderInteractorOperations } from '@agent-device/contracts/interactor-operation-binding';
import { INTERACTOR_OPERATIONS } from '@agent-device/contracts/interactor-operation-catalog';
import { AppError } from '@agent-device/kernel/errors';
import { parseLimrunDeviceId } from './device.ts';
import { isSupportedLimrunRuntimeDevice } from './runtime-device.ts';
import type { AppStateRuntimeResult } from '@agent-device/contracts/app-state-runtime';
import {
  type DeviceBinding,
  providerRuntimeOwner,
  PLATFORM_RUNTIME_REASONS,
  sameRuntimeOwner,
  whenAdmitted,
} from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  createProviderAppLogOperations,
  type ProviderAppLogReader,
  type ProviderAppLogReconnectOutcome,
} from '@agent-device/capture-kit/provider-app-log';
import { availableApplicationLifecycleOperations } from '@agent-device/contracts/application-lifecycle-runtime';
import { limrunAppLogDescriptorCodec, type LimrunAppLogDescriptor } from './app-log-descriptor.ts';
import type { LimrunInstanceOwnership } from './instance-access.ts';
import { bindLimrunApplicationLifecycle } from './lifecycle.ts';
import {
  createLimrunAppDeploymentOperations,
  type LimrunAppDeploymentRuntimeOptions,
} from './deployment-runtime.ts';
import { createLimrunRequestOperationDrain } from './request-cancellation.ts';
import {
  createLimrunScreenRecordingOperations,
  type LimrunScreenRecordingSession,
} from './recording-runtime.ts';
import {
  deploymentOptions,
  limrunAppLogFacts,
  limrunAppLogRecoveryFacts,
  limrunEndedFacts,
  limrunUnavailableFacts,
  limrunReleaseFacts,
} from './facts-runtime.ts';

export type LimrunAppLogReader = ProviderAppLogReader &
  Readonly<{
    platform: 'ios' | 'android';
    leaseId: string;
    instanceId: string;
    ownership: LimrunInstanceOwnership;
  }>;

export type LimrunAppLogReconnectOutcome = ProviderAppLogReconnectOutcome<LimrunAppLogReader>;

export type LimrunPlatformRuntimeOwnerOptions = Omit<
  LimrunAppDeploymentRuntimeOptions,
  'isSessionActive'
> &
  Readonly<{
    bindPerformance(device: DeviceInfo): Promise<LimrunAndroidPerfOperations | undefined>;
    host: PlatformRuntimeHost;
    runtimeInstance: string;
    androidInteractionFacts: ProviderAndroidInteractionFacts;
    ownsDevice(device: DeviceInfo): boolean;
    lifecycleSession?(
      device: DeviceInfo,
    ): import('./lease-ownership.ts').LimrunRuntimeSession | undefined;
    getIosRunner(device: DeviceInfo): LimrunIosRunner | undefined;
    getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined;
    getDeviceSession(device: DeviceInfo): LimrunScreenRecordingSession | undefined;
    resolveAppReference?(device: DeviceInfo, app: string): string;
    openCurrent(device: DeviceInfo): Promise<LimrunAppLogReader | undefined>;
    hasLiveSession(device: DeviceInfo): boolean;
    hasPendingRelease?(device: DeviceInfo): boolean;
    /** A runtime without an account only attaches, and its plugin shuts it down when the booking ends. */
    attachmentEnded?(): boolean;
    /** The entries of the device lease's live `--provider-network-logs` capture, or nothing when none is live. */
    liveNetworkCaptureEntries?(
      device: DeviceInfo,
    ): readonly DestinationTunnelHAREntry[] | undefined;
    reconnect(
      descriptor: LimrunAppLogDescriptor,
      signal?: AbortSignal,
    ): Promise<LimrunAppLogReconnectOutcome>;
    listApps(
      device: DeviceInfo,
      filter: AppsFilter,
      signal: AbortSignal,
    ): Promise<readonly { id: string; name: string }[]>;
    /** Reads app state from the live session, scoped to `app` when the read names one. */
    getAppState(
      device: DeviceInfo,
      app: string | undefined,
      signal: AbortSignal,
    ): Promise<AppStateRuntimeResult>;
    configurePortReverse(
      options: ProviderPortReverseOptions,
    ): Promise<Record<string, unknown> | undefined>;
  }>;

export function createLimrunPlatformRuntimeOwner(
  options: LimrunPlatformRuntimeOwnerOptions,
): PlatformRuntimeOwner {
  const owner = providerRuntimeOwner('limrun', options.runtimeInstance);
  const ownsDevice = (device: DeviceInfo) =>
    isSupportedLimrunRuntimeDevice(device) && options.ownsDevice(device);
  return Object.freeze({
    owner,
    ownsDevice,
    inspectFacts: async (device) => {
      if (!ownsDevice(device)) return limrunUnavailableFacts(options, device);
      if (options.attachmentEnded?.()) return limrunEndedFacts(options, device);
      if (options.hasLiveSession(device)) return limrunAppLogFacts(options, device);
      return options.hasPendingRelease?.(device)
        ? limrunReleaseFacts(options, device)
        : limrunUnavailableFacts(options, device);
    },
    bind: async (request) => {
      if (request.intent.kind === 'exact-owner' && !sameRuntimeOwner(request.intent.owner, owner)) {
        throw new AppError('UNSUPPORTED_OPERATION', 'Limrun app-log owner identity does not match');
      }
      if (!isSupportedLimrunRuntimeDevice(request.device)) {
        throw new AppError(
          'UNSUPPORTED_PLATFORM',
          'Limrun app logs require an iOS, iPadOS, or watchOS simulator or an Android emulator',
        );
      }
      const hasMatchingLiveSession =
        options.ownsDevice(request.device) && options.hasLiveSession(request.device);
      const pendingRelease = options.hasPendingRelease?.(request.device) === true;
      if (request.intent.kind !== 'exact-owner' && !hasMatchingLiveSession && !pendingRelease) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'Limrun provider session is no longer live for the selected device',
          { reason: PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason },
        );
      }
      return bindLimrunAppLogs(
        options,
        owner,
        request.device,
        request.scope.signal,
        pendingRelease ? 'release' : hasMatchingLiveSession ? 'live' : 'recovery',
      );
    },
    shutdown: async () => undefined,
  });
}

function bindLimrunAppLogs(
  options: LimrunPlatformRuntimeOwnerOptions,
  owner: ReturnType<typeof providerRuntimeOwner>,
  device: DeviceInfo,
  signal: AbortSignal,
  mode: 'live' | 'recovery' | 'release',
): DeviceBinding<PlatformRuntimeOperations> {
  const runtimeFacts =
    mode === 'release'
      ? limrunReleaseFacts(options, device)
      : mode === 'recovery'
        ? limrunAppLogRecoveryFacts(options, device)
        : limrunAppLogFacts(options, device);
  const deploymentOperationDrain = createLimrunRequestOperationDrain();
  const appLogs = createProviderAppLogOperations({
    host: options.host,
    device,
    owner,
    signal,
    provider: 'Limrun',
    backend: device.platform === 'apple' ? 'ios-simulator' : 'android',
    sessionCheck: 'limrunSessionAvailable',
    unavailableMessage: 'Limrun app logs require an active instance',
    codec: limrunAppLogDescriptorCodec,
    openCurrent: async () => await options.openCurrent(device),
    describe: (reader, target) => ({
      transport: 'limrun-log-poller' as const,
      platform: reader.platform,
      leaseId: reader.leaseId,
      instanceId: reader.instanceId,
      ownership: reader.ownership,
      appBundleId: target.appBundleId,
      outputPath: target.outputPath,
      ...(target.lifetimeId === undefined ? {} : { lifetimeId: target.lifetimeId }),
    }),
    matchesDevice: (descriptor) => descriptorMatchesDevice(descriptor, device),
    reconnect: async (descriptor, reconnectSignal) =>
      await options.reconnect(descriptor, reconnectSignal),
  });
  const requireLimrunInteractor = (target: DeviceInfo, runner?: RunnerContext): Interactor => {
    const interactor = options.getInteractor(target, runner);
    if (!interactor) throw new AppError('DEVICE_NOT_FOUND', 'Limrun session is unavailable');
    return interactor;
  };
  const interaction = bindProviderInteractionOperations({
    pause: (milliseconds) => sleep(milliseconds, undefined, { signal }),
    screenshotHint: 'Limrun captures through its provider endpoint',
    device,
    signal,
    getInteractor: requireLimrunInteractor,
    presentIosAcquisition: options.host.snapshot.presentIosAcquisition,
    facts: runtimeFacts.operations,
  });
  const runnerOperations = options.getIosRunner(device)?.bindRunnerOperations({
    signal,
    resolveInteractor: async (target, context) => requireLimrunInteractor(target, context),
    snapshot: { capture: interaction, present: options.host.snapshot.presentIosAcquisition },
  });
  const operations = {
    ...appLogs,
    networkDump: async (input) => {
      const captured = options.liveNetworkCaptureEntries?.(device);
      if (captured === undefined) return await appLogs.networkDump(input);
      const { limrunTunnelNetworkDump } = await import('./network-dump.ts');
      return limrunTunnelNetworkDump(captured, input);
    },
    ensureReady: async () => ({ ...device, booted: true }),
    bootTarget: async () => ({ ...device, booted: true }),
    shutdownTarget: async (input) => {
      const parsed = parseLimrunDeviceId(device.id);
      if (!parsed) throw new AppError('DEVICE_NOT_FOUND', 'Limrun device identity is unavailable');
      return await input.releaseLease(parsed.leaseId);
    },
    listApps: async (input) => await options.listApps(input.device, input.filter, signal),
    ...availableApplicationLifecycleOperations(
      bindLimrunApplicationLifecycle(
        {
          device,
          signal,
          getInteractor: requireLimrunInteractor,
          resolveAppReference: (app) => options.resolveAppReference?.(device, app) ?? app,
          session: options.lifecycleSession?.(device),
          configurePortReverse: options.configurePortReverse,
        },
        options.getIosRunner(device)?.bindApplicationLifecycle({
          signal,
          clock: options.host.clock,
          resolveInteractor: async (target, context) => requireLimrunInteractor(target, context),
        }),
      ),
      runtimeFacts.operations,
    ),
    ...interaction,
    ...runnerOperations,
    ...whenAdmitted(runtimeFacts.operations.perfMemorySample, () =>
      device.platform === 'android'
        ? createLimrunAndroidPerfOperations(() => options.bindPerformance(device), signal)
        : createLimrunIosPerfOperations(() => options.lifecycleSession?.(device), signal),
    ),
    appState: async (input) => {
      const state = await runnerOperations?.appState(input);
      // A stopped runner returns no state; still prove the remote instance can answer.
      return state?.applicationState !== undefined
        ? state
        : await options.getAppState(device, input?.appBundleId, signal);
    },
    ...bindAdmittedProviderInteractorOperations({
      operations: INTERACTOR_OPERATIONS,
      device,
      signal,
      resolveInteractor: (runner) => requireLimrunInteractor(device, runner),
      facts: runtimeFacts.operations,
    }),
    ...createLimrunAppDeploymentOperations(
      deploymentOptions(options),
      device,
      signal,
      deploymentOperationDrain,
    ),
    ...createLimrunScreenRecordingOperations({
      host: options.host,
      device,
      owner,
      signal,
      getDeviceSession: options.getDeviceSession,
    }),
  } satisfies DeviceBinding<PlatformRuntimeOperations>['operations'];
  return Object.freeze({
    device,
    owner,
    facts: runtimeFacts,
    operations: Object.freeze(
      mode === 'release'
        ? {
            appLogReattach: appLogs.appLogReattach,
            appLogCleanup: appLogs.appLogCleanup,
            resolveOpenTarget: operations.resolveOpenTarget,
            closeApplication: operations.closeApplication,
            finalizeApplicationClose: async () => ({}),
            ...whenAdmitted(runtimeFacts.operations.clearRuntimeHints, () => ({
              clearRuntimeHints: async () => undefined,
            })),
            shutdownTarget: operations.shutdownTarget,
          }
        : mode === 'recovery'
          ? { appLogReattach: appLogs.appLogReattach, appLogCleanup: appLogs.appLogCleanup }
          : operations,
    ),
    [Symbol.asyncDispose]: async () => await deploymentOperationDrain[Symbol.asyncDispose](),
  });
}

function descriptorMatchesDevice(descriptor: LimrunAppLogDescriptor, device: DeviceInfo): boolean {
  if (!isSupportedLimrunRuntimeDevice(device)) return false;
  const parsed = parseLimrunDeviceId(device.id);
  return (
    parsed !== undefined &&
    parsed.leaseId === descriptor.leaseId &&
    parsed.platform === descriptor.platform &&
    (device.platform === 'apple'
      ? descriptor.platform === 'ios'
      : descriptor.platform === 'android')
  );
}
