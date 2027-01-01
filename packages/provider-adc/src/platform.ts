import { setTimeout as sleep } from 'node:timers/promises';
import type { ProviderAndroidHost } from 'agent-device/plugins/device-host';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import type { ProviderDeviceRuntime } from '@agent-device/contracts/device';
import type { RunnerContext } from '@agent-device/contracts/interactor-types';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  sameRuntimeOwner,
  unavailableFact,
  PLATFORM_RUNTIME_REASONS,
  type RuntimeOwnerRef,
} from '@agent-device/contracts/platform-runtime';
import {
  createFullyUnavailablePlatformRuntimeFacts,
  createUnavailablePlatformRuntimeFacts,
} from '@agent-device/contracts/platform-runtime-unavailable';
import {
  bindProviderInteractionOperations,
  loadProviderAndroidInteractionFacts,
} from '@agent-device/capture-kit/provider-interaction';
import { INTERACTOR_OPERATIONS } from '@agent-device/contracts/interactor-operation-catalog';
import { bindAdmittedProviderInteractorOperations } from '@agent-device/contracts/interactor-operation-binding';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import { perfRuntimeOperationFacts } from '@agent-device/contracts/perf-runtime';
import {
  availableApplicationLifecycleOperations,
  type CloseApplicationInput,
} from '@agent-device/contracts/application-lifecycle-runtime';
import {
  bindDirectApplicationLifecycle,
  bindProviderApplicationLifecycleInteractor,
} from '@agent-device/contracts/application-lifecycle-interaction';
import {
  listAndroidAppsWithAdb,
  loadAndroidClipboardSupport,
} from '@agent-device/platform-android/mechanics';

import { adcInstaller } from './install.ts';
import { isReconnecting } from './private-server.ts';
import type { AdcSession } from './runtime.ts';

const available = { available: true } as const;
const unsupported = unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason);
const unavailable = createFullyUnavailablePlatformRuntimeFacts(unsupported);
const disconnected = createFullyUnavailablePlatformRuntimeFacts(
  unavailableFact(PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason),
);
const mediaUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'media add is not available on ADC devices.',
);
const locationCoordinatesUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'ADC devices do not support setting location coordinates. Use an Android emulator.',
);
const permissionOtherAppUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'ADC changes permissions only for the session app. Open the app first, and name no other app.',
);

/** Cleanup of an ending session must not fail only because the device connection is gone. */
function toleratesEndedConnection(error: unknown) {
  if (isReconnecting(error)) return;
  if (error instanceof AppError && error.details?.reason === LEASE_REASONS.connectionClosed.reason)
    return;
  throw error;
}

function endsOnlyTheSession(input: CloseApplicationInput) {
  const { endingSession, ensureReady, mode, positionals, appBundleId } = input;
  if (!endingSession || ensureReady || mode === 'kill') return false;
  return positionals.every((app) => app === appBundleId);
}

export async function createPlatformOwner(
  owner: RuntimeOwnerRef,
  runtime: ProviderDeviceRuntime,
  host: PlatformRuntimeHost,
  android: Pick<
    ProviderAndroidHost,
    'getForegroundApp' | 'bindRuntimeHints' | 'bindDeployment' | 'bindPerformance' | 'bindAppLogs'
  >,
  sessionFor: (device: DeviceInfo) => AdcSession,
  liveSessionFor: (device: DeviceInfo) => AdcSession | undefined,
  issuedLease: (device: DeviceInfo) => string | undefined,
): Promise<PlatformRuntimeOwner> {
  const [providerAndroidInteractionFacts, clipboardSupport] = await Promise.all([
    loadProviderAndroidInteractionFacts(),
    loadAndroidClipboardSupport(),
  ]);
  const ownsDevice = runtime.ownsDevice;
  async function probeClipboard(session: AdcSession) {
    if (session.clipboard.kind === 'known') return;
    if (session.clipboard.kind === 'probing') {
      await session.clipboard.pending;
      return;
    }
    const pending = clipboardSupport.probeAndroidClipboardShellSupport(
      session.adb.exec,
      AbortSignal.timeout(5_000),
    );
    session.clipboard = { kind: 'probing', pending };
    try {
      const support = await pending;
      if (support !== 'probe-failed') session.clipboard = { kind: 'known', support };
    } finally {
      if (session.clipboard.kind === 'probing') session.clipboard = { kind: 'unprobed' };
    }
  }

  function factsFor(device: DeviceInfo) {
    const session = liveSessionFor(device);
    if (!session && ownsDevice(device)) {
      const facts = createUnavailablePlatformRuntimeFacts(device, owner, disconnected);
      return {
        ...facts,
        operations: {
          ...facts.operations,
          closeApplication: available,
          finalizeApplicationClose: available,
          clearRuntimeHints: available,
          shutdownTarget: available,
        },
      };
    }
    const base = createUnavailablePlatformRuntimeFacts(device, owner, unavailable);
    if (!session) return base;
    const support = session.clipboard.kind === 'known' ? session.clipboard.support : 'probe-failed';
    const clipboardWrite = clipboardSupport.androidClipboardRuntimeFact(support);
    return {
      device: base.device,
      operations: {
        ...base.operations,
        ...providerAndroidInteractionFacts(device, clipboardWrite),
        ...settingsRuntimeOperationFacts({
          target: available,
          unsupported,
          write: {
            location: available,
            appearance: available,
            locale: available,
            permission: available,
          },
          refusedWriteForms: {
            'location-coordinates': locationCoordinatesUnavailable,
            'permission-other-app': permissionOtherAppUnavailable,
          },
          read: { 'text-size': available },
        }),
        ...perfRuntimeOperationFacts({
          frames: available,
          memorySample: available,
          memorySnapshot: available,
          nativeCapture: available,
          profileReport: available,
        }),
        appLogInspect: available,
        appLogDoctor: available,
        appLogStart: available,
        appLogReattach: available,
        appLogCleanup: available,
        captureSnapshot: available,
        captureSnapshotWithoutActiveApp: available,
        captureScreenshot: available,
        readTextAtPoint: available,
        resolveOpenTarget: available,
        prepareApplicationOpen: available,
        openApplication: available,
        applyRuntimeHints: available,
        clearRuntimeHints: available,
        closeApplication: available,
        finalizeApplicationClose: available,
        listApps: available,
        appState: available,
        ensureReady: available,
        bootTarget: available,
        shutdownTarget: available,
        deployApp: available,
        materializeAppSource: available,
        deployMaterializedApp: available,
        uninstallApp: available,
        sendPushNotification: available,
        addMedia: mediaUnavailable,
      },
    };
  }
  return {
    owner,
    ownsDevice,
    async inspectFacts(device, requested) {
      // Only the write leg consults the shell probe: the read has no route on this lease
      // (#2685), so a read-only inspection must not pay for a probe its fact never reads.
      if (requested?.includes('writeClipboard')) {
        const session = liveSessionFor(device);
        if (session) await probeClipboard(session);
      }
      return factsFor(device);
    },
    async bind({ device, intent, scope }) {
      if (
        !ownsDevice(device) ||
        (intent.kind === 'exact-owner' && !sameRuntimeOwner(intent.owner, owner))
      )
        throw new AppError('DEVICE_NOT_FOUND', 'No active ADC lease owns this device.');
      const facts = factsFor(device);
      const signal = scope.signal;
      const issued = issuedLease(device);
      if (intent.kind === 'ordinary' && issued !== undefined && !liveSessionFor(device)) {
        // The tunnel is gone. Only the original lease can finish teardown; no native
        // operations or local ADB are available on a release-only binding.
        return {
          owner,
          device,
          facts,
          operations: {
            async closeApplication(input) {
              if (!endsOnlyTheSession(input)) {
                throw new AppError('DEVICE_NOT_FOUND', 'ADC lease is closed.', {
                  reason: LEASE_REASONS.connectionClosed.reason,
                });
              }
            },
            finalizeApplicationClose: async () => {},
            clearRuntimeHints: async () => {},
            shutdownTarget: async ({ releaseLease }) => await releaseLease(issued),
          },
          [Symbol.asyncDispose]: async () => {},
        };
      }
      // The binding keeps the lease it was made for. A later lease that reuses the serial is not
      // this binding's, so a call after the lease ends is refused rather than resolved again.
      const session = sessionFor(device);
      const { adb } = session;
      function requireInteractor(runner?: RunnerContext) {
        const interactor =
          liveSessionFor(device) === session ? runtime.getInteractor(device, runner) : undefined;
        if (!interactor)
          throw new AppError('DEVICE_NOT_FOUND', 'ADC lease is closed.', {
            reason: LEASE_REASONS.connectionClosed.reason,
          });
        return interactor;
      }
      async function readyDevice() {
        requireInteractor();
        session.requireOnline();
        return device;
      }
      const interaction = bindProviderInteractionOperations({
        pause: (milliseconds) => sleep(milliseconds, undefined, { signal }),
        device,
        signal,
        facts: facts.operations,
        getInteractor: (_device, runner) => requireInteractor(runner),
        screenshotHint: 'ADC captures the leased Android display.',
      });
      const binding = bindProviderApplicationLifecycleInteractor({
        device,
        signal,
        resolveInteractor: requireInteractor,
      });
      // Binding reads no host state; the perf host is read when a perf operation runs.
      const performance = async () =>
        await android.bindPerformance(device, adb, host.perf.android, owner);
      let bound: ReturnType<typeof android.bindAppLogs> | undefined;
      const appLogs = () =>
        (bound ??= android
          .bindAppLogs(adb, host, owner, { device, intent, scope })
          .catch((error: unknown) => {
            bound = undefined;
            throw error;
          }));
      const direct = bindDirectApplicationLifecycle({
        binding,
        owner: 'ADC',
        openTargetIdentity: 'bundle-id',
        closeBeforeRelaunch: true,
      });
      const metro = android.bindRuntimeHints(device, adb);
      const lifecycle: typeof direct = {
        ...direct,
        applyRuntimeHints: metro.applyRuntimeHints,
        clearRuntimeHints: async (input) => {
          const clearing = metro.clearRuntimeHints(input);
          await (input.endingSession ? clearing.catch(toleratesEndedConnection) : clearing);
        },
        closeApplication: async (input) => {
          const closing = direct.closeApplication(input);
          await (endsOnlyTheSession(input) ? closing.catch(toleratesEndedConnection) : closing);
        },
        prepareApplicationOpen: async (input) => {
          await direct.prepareApplicationOpen(input);
          return {
            startMetroForward: async (port: number) => {
              const { reverses } = session;
              const endpoint = `tcp:${port}`;
              const existing = reverses.get(endpoint);
              const release = await metro.forward(port);
              const created = reverses.get(endpoint);
              return async () => {
                // A forward can also reuse a reverse that it does not own.
                if (created !== existing && reverses.get(endpoint) === created)
                  reverses.delete(endpoint);
                await release().catch(toleratesEndedConnection);
              };
            },
          };
        },
        openApplication: async (input) =>
          await direct.openApplication(input.runtimeHints ? await metro.prepare(input) : input),
      };
      const deployment = await android.bindDeployment(device, adb, {
        host,
        signal,
        install: adcInstaller(adb),
      });
      return {
        owner,
        device,
        facts,
        operations: {
          ...interaction,
          ...deployment,
          ...availableApplicationLifecycleOperations(lifecycle, facts.operations),
          ...bindAdmittedProviderInteractorOperations({
            operations: INTERACTOR_OPERATIONS,
            device,
            signal,
            resolveInteractor: requireInteractor,
            facts: facts.operations,
          }),
          perfFrames: async (input) => await (await performance()).perfFrames(input),
          perfMemorySample: async (input) => await (await performance()).perfMemorySample(input),
          perfMemorySnapshot: async (input) =>
            await (await performance()).perfMemorySnapshot(input),
          perfNativeCaptureStart: async (input) =>
            await (await performance()).perfNativeCaptureStart(input),
          perfNativeCaptureReattach: async (input) =>
            await (await performance()).perfNativeCaptureReattach(input),
          perfNativeCaptureCleanup: async (input) =>
            await (await performance()).perfNativeCaptureCleanup(input),
          perfProfileReport: async (input) => await (await performance()).perfProfileReport(input),
          appLogInspect: async () => await (await appLogs()).appLogInspect(),
          appLogDoctor: async (input) => await (await appLogs()).appLogDoctor(input),
          appLogStart: async (input) => await (await appLogs()).appLogStart(input),
          appLogReattach: async (input) => await (await appLogs()).appLogReattach(input),
          appLogCleanup: async (input) => await (await appLogs()).appLogCleanup(input),
          ensureReady: readyDevice,
          bootTarget: readyDevice,
          shutdownTarget: async ({ releaseLease }) => await releaseLease(session.leaseId),
          async listApps({ filter }) {
            const apps = await listAndroidAppsWithAdb(adb.exec, {
              filter,
              target: device.target === 'tv' ? 'tv' : 'mobile',
            });
            return apps.map((app) => ({ id: app.package, name: app.name }));
          },
          async appState() {
            const app = await android.getForegroundApp(adb.exec, signal);
            return { package: app?.appId, activity: app?.activity };
          },
        },
        [Symbol.asyncDispose]: async () => {},
      };
    },
    shutdown: async () => {},
  };
}
