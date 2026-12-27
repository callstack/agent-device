import type {
  AccessibilityAuditInput,
  AccessibilityAuditRuntimeOperations,
} from '@agent-device/contracts/capture';
import { isRunnerServedIos } from './native-audit-support.ts';
import {
  appleRunnerInteractionFacts,
  applePrepareAppleRunnerFact,
} from './runner-interaction-facts.ts';
import {
  type DeviceBinding,
  type RuntimeOperationFact,
  localRuntimeOwner,
  unavailableFact,
  whenAdmitted,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import type { NetworkDumpInput } from '@agent-device/contracts/network-runtime';
import type { AppStateRuntimeOperations } from '@agent-device/contracts/app-state-runtime';
import { bindAppleAppStateRuntime } from './app-state-runtime.ts';
import { createSimulatorDisplayRuntime } from './simulator-display/runtime.ts';
import { appleScreenshotCaptureCapabilities } from './screenshot-support.ts';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  applicationLifecycleOperationFacts,
  availableApplicationLifecycleOperations,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { bindElementTextRuntime } from '@agent-device/contracts/element-text-runtime';
import { bindLocalFocusInteractor } from '@agent-device/contracts/focus-runtime';
import { bindLocalGestureInteractor } from '@agent-device/contracts/gesture-runtime';
import { bindLocalScrollInteractor } from '@agent-device/contracts/scroll-runtime';
import {
  bindLocalScreenshotInteractor,
  screenshotRuntimeOperationFacts,
} from '@agent-device/contracts/screenshot-runtime';
import { type SelectorObservationRuntimeOperations } from '@agent-device/contracts/selector-observation-runtime';
import { bindLocalTypeTextInteractor } from '@agent-device/contracts/type-text-runtime';
import { bindLocalTouchInteractor } from '@agent-device/contracts/touch-runtime';
import { viewportRuntimeOperationFacts } from '@agent-device/contracts/viewport-runtime';
import { isIosFamily, isMacOs, type DeviceInfo } from '@agent-device/kernel/device';
import { audioProbeRuntimeOperationFacts } from '@agent-device/contracts/audio-probe-runtime';
import { perfRuntimeOperationFacts } from '@agent-device/contracts/perf-runtime';
import { createHostAudioProbeCaptureOperations } from '@agent-device/capture-kit';
import { appleAudioProbeCaptureFact } from './audio/runtime.ts';
import { createApplePerfOperations } from './perf/runtime.ts';
import { createAppleAppLogRuntime } from './logs/runtime.ts';
import { dumpAppleNetworkTraffic } from './network/runtime.ts';
import {
  appleScreenRecordingFacts,
  createAppleScreenRecordingOperations,
} from './recording/runtime.ts';
import type { EnsureReadyInput } from '@agent-device/contracts/device-readiness-runtime';
import { ensureAppleReady } from './readiness/runtime.ts';
import { bindAppleApplicationLifecycle } from './lifecycle.ts';
import {
  appleAppDeploymentFacts,
  createAppleAppDeploymentOperations,
} from './deployment/runtime.ts';
import { createAppleNavigationOperations } from './navigation/runtime.ts';
import { createAppleSystemOperations } from './system/runtime.ts';
import { appleFoldableFacts, createAppleFoldableOperations } from './foldable/runtime.ts';
import { bindAppleFindTextRuntime, bindAppleSnapshotRuntime } from './runtime-snapshot.ts';
import { bindAppleQuerySelectorRuntime } from './runtime-selector-query.ts';
import {
  macOsHelperSurface,
  readMacOsAppBackend,
  type MacOsAppBackend,
} from '@agent-device/contracts/session';
import { macOsDesktop } from './core/macos-desktop.ts';
import { isMacOsLeafInstalled } from './macos-leaf.ts';
import { applyWatchOsOperationFacts, bindWatchOsOperations } from './os/watchos/facts.ts';
import { createAppleSnapshotRoute } from './snapshot-route.ts';
import {
  applyNativeOnlyOperationFacts,
  bindNativeOnlyOperations,
  isNativeOnlyIosSimulator,
  NATIVE_ONLY_SCREENSHOT_BACKENDS,
} from './simulator-native-only.ts';

const owner = localRuntimeOwner('apple');
const available = Object.freeze({ available: true } as const);
const unavailable = unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason);
const viewportUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'viewport resizes web targets only (--platform web). Apple screen geometry is fixed by the selected simulator or device type — open a different simulator to test another screen size.',
);
const audioQueryUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'the stateless audio page probe is a web-session operation; Apple targets use the host capture.',
);
const perfUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
  'perf requires an Apple simulator, macOS device, or CoreDevice-backed physical Apple device.',
);

/** Neither simctl nor CoreDevice injects a call or text message into an Apple target. */
const telephonyUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'telephony simulates calls and SMS through the Android emulator console; Apple simulators and devices expose no host control that injects a call or text message.',
);

const headlessUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Headless boot is supported only for local Android emulators.',
);

const runtimeHintsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'Runtime hints are supported only for local iOS-family simulators and Android devices.',
);

const appleOpenTargetKindUnavailable = unsupportedAppleDeviceKind(
  'open is supported only for Apple simulators and devices.',
);

const appleCloseTargetKindUnavailable = unsupportedAppleDeviceKind(
  'close is supported only for Apple simulators and devices.',
);
const portReverseUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Port reverse is supported only by an owning provider runtime.',
);
const shutdownKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'shutdown is supported only for Apple simulators and Android emulators.',
);

const screenshotKindUnavailable = unsupportedAppleDeviceKind(
  'screenshot is supported only for Apple simulators and devices.',
);

function unsupportedAppleDeviceKind(hint: string) {
  return unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason, hint);
}

function shutdownFact(device: DeviceInfo) {
  if (!isIosFamily(device)) return unavailable;
  return device.kind === 'simulator' ? available : shutdownKindUnavailable;
}

function appleApplicationLifecycleFacts(device: DeviceInfo) {
  const openTarget = appleOpenTargetFact(device);
  const prepareAppleRunner = applePrepareAppleRunnerFact(device);
  const closeTarget = appleCloseTargetFact(device);
  const runtimeHints = appleRuntimeHintsFact(device);
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: openTarget,
    prepareApplicationOpen: openTarget,
    openApplication: openTarget,
    applyRuntimeHints: runtimeHints,
    clearRuntimeHints: runtimeHints,
    closeApplication: closeTarget,
    finalizeApplicationClose: closeTarget,
    prepareAppleRunner,
    configureProviderPortReverse: portReverseUnavailable,
  });
}

function appleOpenTargetFact(device: DeviceInfo) {
  return device.kind === 'simulator' || device.kind === 'device'
    ? available
    : appleOpenTargetKindUnavailable;
}

function appleCloseTargetFact(device: DeviceInfo) {
  return device.kind === 'simulator' || device.kind === 'device'
    ? available
    : appleCloseTargetKindUnavailable;
}

function appleRuntimeHintsFact(device: DeviceInfo) {
  return isIosFamily(device) && device.kind === 'simulator' ? available : runtimeHintsUnavailable;
}

function appInventoryFacts(device: DeviceInfo) {
  if (device.kind === 'device' && device.iosPhysicalDeviceBackend === 'xctest') {
    return unavailableFact(
      PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
      'App inventory is available only on CoreDevice-backed physical iOS devices.',
    );
  }
  return available;
}

export function createApplePlatformRuntime(host: PlatformRuntimeHost): PlatformRuntimeOwner {
  const appLogs = createAppleAppLogRuntime(host);
  const snapshotRoute = createAppleSnapshotRoute(host);
  const simulatorInput = new AbortController();
  const display = createSimulatorDisplayRuntime();
  // A daemon setting, read on the first macOS device and kept for the owner's lifetime so facts and
  // bindings agree on it. Other Apple devices never read it, so a bad value cannot fail them.
  let resolvedMacOsAppBackend: MacOsAppBackend | undefined;
  const macOsAppBackend = (device: DeviceInfo): MacOsAppBackend =>
    isMacOs(device)
      ? (resolvedMacOsAppBackend ??= readMacOsAppBackend((name) => host.hostEnvironment.env[name]))
      : 'xctest';
  const inspectLeafFacts = async (device: DeviceInfo) => {
    const logs = await appLogs.inspectFacts(device);
    const deployment = appleAppDeploymentFacts(device);
    const leafRecordingFacts = appleScreenRecordingFacts(device);
    const hostAvailability = leafRecordingFacts.available
      ? await host.screenRecording.apple.availability(device)
      : undefined;
    const recordingFacts =
      leafRecordingFacts.available && hostAvailability?.available === false
        ? unavailableFact(
            PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
            hostAvailability.hint,
          )
        : leafRecordingFacts;
    const boot = isMacOs(device) ? unavailable : available;
    const apps = appInventoryFacts(device);
    return Object.freeze({
      device: logs.device,
      operations: applyWatchOsOperationFacts(device, {
        ...logs.operations,
        ...deployment,
        accessibilityAudit: isRunnerServedIos(device)
          ? available
          : unavailableFact(
              PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
              'Native accessibility audit requires an iOS target served by the XCTest runner.',
            ),
        networkDump: available,
        screenRecordingStart: recordingFacts,
        screenRecordingReattach: recordingFacts,
        screenRecordingCleanup: recordingFacts,
        ...appleRunnerInteractionFacts(device),
        ...screenshotRuntimeOperationFacts({ capture: appleScreenshotFact(device) }),
        ...viewportRuntimeOperationFacts({ setViewport: viewportUnavailable }),
        ...appleFoldableFacts(device),
        sendTelephonyEvent: telephonyUnavailable,
        ...audioProbeRuntimeOperationFacts({
          capture: appleAudioProbeCaptureFact(device),
          query: audioQueryUnavailable,
        }),
        ...perfRuntimeOperationFacts(applePerfFacts(device)),
        pullDebugCrashes: appleDebugCrashesFact(device),
        ensureReady: available,
        bootTarget: boot,
        bootTargetHeadless: headlessUnavailable,
        listApps: apps,
        ...appleApplicationLifecycleFacts(device),
        shutdownTarget: shutdownFact(device),
        // Under the native backend the installed macOS leaf names what only the runner serves. With
        // no package installed there is nothing to ask: the facts answer no native refusal, and the
        // typed `plugin-not-installed` outcome stays with the commands that need the leaf.
        ...(isMacOs(device) && macOsAppBackend(device) === 'native' && isMacOsLeafInstalled()
          ? await macOsDesktop().nativeBackendFacts()
          : {}),
      }),
    });
  };
  const inspectFacts = async (device: DeviceInfo) => {
    const facts = await inspectLeafFacts(device);
    return Object.freeze({
      ...facts,
      operations: applyNativeOnlyOperationFacts(device, facts.operations),
    });
  };
  return Object.freeze({
    owner,
    ownsDevice: (device) => device.platform === 'apple',
    inspectFacts,
    bind: async (request) => {
      const logs = await appLogs.bind(request);
      const facts = await inspectFacts(request.device);
      const nativeOnly = isNativeOnlyIosSimulator(request.device);
      const nativePress = nativeOnly
        ? (await import('./simulator-press.ts')).bindNativeSimulatorPress(
            request.device,
            request.scope.signal,
            snapshotRoute,
            simulatorInput.signal,
          )
        : undefined;
      const recordingFacts = facts.operations.screenRecordingStart;
      // Typed on its own so the operations literal below stays within what tsc can represent.
      const appStateOperations: Partial<AppStateRuntimeOperations> = whenAdmitted(
        facts.operations.appState,
        () =>
          bindAppleAppStateRuntime(host, {
            device: request.device,
            signal: request.scope.signal,
            resolveInteractor: host.localInteractors.resolve,
            readExitReason: async (...launch) => {
              const { readSimulatorExitReason } = await import('./launch-exit-reason.ts');
              return await readSimulatorExitReason(host, request, ...launch);
            },
          }),
      );
      // Typed on its own for the same union-budget reason as `appStateOperations`.
      const selectorQueryOperations: Partial<SelectorObservationRuntimeOperations> = whenAdmitted(
        facts.operations.querySelector,
        () =>
          nativePress
            ? { querySelector: nativePress.querySelector }
            : bindAppleQuerySelectorRuntime({
                device: request.device,
                signal: request.scope.signal,
              }),
      );
      const nativeAuditOperations: Partial<AccessibilityAuditRuntimeOperations> = whenAdmitted(
        facts.operations.accessibilityAudit,
        () => ({
          accessibilityAudit: async (input: AccessibilityAuditInput) => {
            const { collectNativeAudit } = await import('./native-audit.ts');
            return await collectNativeAudit(request.device, input, request.scope.signal);
          },
        }),
      );
      const debugCrashesOperations: Partial<Pick<PlatformRuntimeOperations, 'pullDebugCrashes'>> =
        whenAdmitted(facts.operations.pullDebugCrashes, () => ({
          pullDebugCrashes: async (input) => {
            request.scope.signal.throwIfAborted();
            const { pullPhysicalIosCrashArtifacts } = await import('./core/debug-crashes.ts');
            return await pullPhysicalIosCrashArtifacts(request.device, input, {
              signal: request.scope.signal,
            });
          },
        }));
      const operations: DeviceBinding<PlatformRuntimeOperations>['operations'] = {
        ...nativeAuditOperations,
        ...debugCrashesOperations,
        ...appStateOperations,
        ...selectorQueryOperations,
        ...logs.operations,
        ...createAppleAppDeploymentOperations({
          host,
          device: request.device,
          signal: request.scope.signal,
        }),
        networkDump: async (input: NetworkDumpInput) =>
          await dumpAppleNetworkTraffic(host, request.device, input, request.scope.signal),
        ...whenAdmitted(recordingFacts, () =>
          createAppleScreenRecordingOperations({
            host,
            device: request.device,
            owner,
            signal: request.scope.signal,
          }),
        ),
        ...whenAdmitted(facts.operations.audioProbeStart, () =>
          createHostAudioProbeCaptureOperations({
            host: host.audioProbe.hostCapture,
            device: request.device,
            owner,
          }),
        ),
        ...whenAdmitted(facts.operations.perfFrames, () =>
          createApplePerfOperations({
            resolveHost: () => host.perf.apple,
            device: request.device,
            owner,
          }),
        ),
        ...whenAdmitted(facts.operations.captureSnapshot, () =>
          bindAppleSnapshotRuntime(
            host,
            {
              device: request.device,
              signal: request.scope.signal,
              appBackend: macOsAppBackend(request.device),
            },
            snapshotRoute,
          ),
        ),
        ...whenAdmitted(facts.operations.captureScreenshot, () =>
          display.bind(
            bindLocalScreenshotInteractor({
              device: request.device,
              signal: request.scope.signal,
              resolveInteractor: host.localInteractors.resolve,
              captureCapabilities: (options) => ({
                ...appleScreenshotCaptureCapabilities(
                  request.device,
                  options,
                  isMacOs(request.device)
                    ? macOsHelperSurface(options.surface, macOsAppBackend(request.device))
                    : undefined,
                ),
                ...(isNativeOnlyIosSimulator(request.device)
                  ? NATIVE_ONLY_SCREENSHOT_BACKENDS
                  : {}),
              }),
            }),
          ),
        ),
        ...whenAdmitted(facts.operations.focusPoint, () =>
          bindLocalFocusInteractor({
            device: request.device,
            signal: request.scope.signal,
            resolveInteractor: host.localInteractors.resolve,
          }),
        ),
        ...bindLocalGestureInteractor({
          device: request.device,
          signal: request.scope.signal,
          facts: facts.operations,
          resolveInteractor: host.localInteractors.resolve,
        }),
        ...whenAdmitted(facts.operations.scrollDirection, () =>
          nativeOnly
            ? {
                scrollDirection: async (
                  input: import('@agent-device/contracts/scroll-runtime').ScrollDirectionInput,
                ) => {
                  const { scrollOnSimulator } = await import('./simulator-scroll.ts');
                  const { sendSimulatorContact, prepareSimulatorContact } =
                    await import('./simulator-input/contact.ts');
                  const {
                    device,
                    scope: { signal },
                  } = request;
                  const { simulatorAddressFor } = await import('./core/simctl.ts');
                  await prepareSimulatorContact(signal);
                  return scrollOnSimulator(
                    input,
                    signal,
                    () =>
                      snapshotRoute.captureForegroundOwner(
                        device,
                        { options: { appBundleId: input.target?.appBundleId } },
                        signal,
                      ),
                    (points, expectedPid) =>
                      sendSimulatorContact({
                        udid: simulatorAddressFor(device).udid,
                        expectedPid,
                        points,
                        settledScroll: true,
                        runtimeLifetime: simulatorInput.signal,
                        signal,
                      }),
                  );
                },
              }
            : bindLocalScrollInteractor({
                device: request.device,
                signal: request.scope.signal,
                resolveInteractor: host.localInteractors.resolve,
              }),
        ),
        ...whenAdmitted(facts.operations.typeText, () =>
          nativePress
            ? { typeText: nativePress.typeText }
            : bindLocalTypeTextInteractor({
                device: request.device,
                signal: request.scope.signal,
                resolveInteractor: host.localInteractors.resolve,
              }),
        ),
        ...whenAdmitted(facts.operations.tapPoint, () =>
          nativePress
            ? { tapPoint: nativePress.tapPoint }
            : bindLocalTouchInteractor({
                device: request.device,
                signal: request.scope.signal,
                resolveInteractor: host.localInteractors.resolve,
                facts: facts.operations,
                pause: async (milliseconds) =>
                  await host.clock.sleep(milliseconds, request.scope.signal),
              }),
        ),
        ...whenAdmitted(facts.operations.readTextAtPoint, () =>
          bindElementTextRuntime({
            device: request.device,
            signal: request.scope.signal,
            resolveInteractor: host.localInteractors.resolve,
          }),
        ),
        ...whenAdmitted(facts.operations.findText, () =>
          bindAppleFindTextRuntime(host, {
            device: request.device,
            signal: request.scope.signal,
            appBackend: macOsAppBackend(request.device),
          }),
        ),
        ...createAppleNavigationOperations({
          host,
          device: request.device,
          signal: request.scope.signal,
          admitted: facts.operations,
        }),
        ...createAppleSystemOperations({
          host,
          device: request.device,
          signal: request.scope.signal,
        }),
        ...createAppleFoldableOperations({
          device: request.device,
          signal: request.scope.signal,
        }),
        ...whenAdmitted(facts.operations.ensureReady, () => ({
          ensureReady: async ({ skipRunnerWarmup }: EnsureReadyInput) =>
            await ensureAppleReady(host, request.device, request.scope.signal, {
              skipRunnerWarmup,
            }),
        })),
        ...whenAdmitted(facts.operations.bootTarget, () => ({
          bootTarget: async (input: EnsureReadyInput) =>
            await ensureAppleReady(host, request.device, request.scope.signal, {
              deadlineAtMs: input.deadlineAtMs,
            }),
        })),
        ...whenAdmitted(facts.operations.listApps, () => ({
          listApps: async (input: { device: DeviceInfo; filter: 'all' | 'user-installed' }) => {
            request.scope.signal.throwIfAborted();
            const { listIosApps } = await import('./core/app-resolution.ts');
            const apps = await listIosApps(input.device, input.filter, {
              signal: request.scope.signal,
            });
            return apps.map((app) => ({
              id: app.bundleId,
              name: app.name,
            }));
          },
        })),
        ...availableApplicationLifecycleOperations(
          bindAppleApplicationLifecycle({
            host,
            device: request.device,
            signal: request.scope.signal,
            observation: snapshotRoute,
            prewarmDisplay: display.prewarm,
          }),
          facts.operations,
        ),
        ...whenAdmitted(facts.operations.shutdownTarget, () => ({
          shutdownTarget: async () =>
            await host.deviceShutdown.apple.shutdownTarget(request.device, request.scope.signal),
        })),
      };
      return Object.freeze({
        device: logs.device,
        owner,
        facts,
        operations: Object.freeze(
          bindNativeOnlyOperations(
            request.device,
            bindWatchOsOperations(request.device, facts.operations, operations),
          ),
        ),
        [Symbol.asyncDispose]: async () => await logs[Symbol.asyncDispose](),
      }) satisfies DeviceBinding<PlatformRuntimeOperations>;
    },
    shutdown: async () => {
      simulatorInput.abort();
      await Promise.all([appLogs.shutdown(), snapshotRoute.shutdown(), display.close()]);
    },
  });
}

function applePerfFacts(device: DeviceInfo): Readonly<{
  frames: RuntimeOperationFact;
  memorySample: RuntimeOperationFact;
  memorySnapshot: RuntimeOperationFact;
  nativeCapture: RuntimeOperationFact;
  profileReport: RuntimeOperationFact;
}> {
  const supported = device.iosPhysicalDeviceBackend !== 'xctest';
  const fact = supported ? available : perfUnavailable;
  return {
    frames: fact,
    memorySample: fact,
    memorySnapshot: fact,
    nativeCapture: fact,
    profileReport: fact,
  };
}

function appleDebugCrashesFact(device: DeviceInfo): RuntimeOperationFact {
  if (!isIosFamily(device) || device.kind !== 'device') {
    return unsupportedAppleDeviceKind('debug crashes targets physical iOS devices.');
  }
  if (device.iosPhysicalDeviceBackend === 'xctest') {
    return unavailableFact(
      PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
      'debug crashes requires a CoreDevice-backed physical iOS device.',
    );
  }
  return available;
}

/**
 * macOS surface selection (app window vs desktop/menubar) lives inside the Apple interactor's own
 * capture, so the ordinary local interactor binding covers every admitted Apple cell — unlike
 * snapshot, whose desktop surfaces come from a separate host port.
 */
function appleScreenshotFact(device: DeviceInfo) {
  return device.kind === 'simulator' || device.kind === 'device'
    ? available
    : screenshotKindUnavailable;
}

/**
 * An operation is present on a binding only when the owner's own facts admitted it. One helper so
 * the binding below reads as a list of admitted operations rather than a chain of branches — and
 * so the next operation added here costs no additional complexity.
 */
