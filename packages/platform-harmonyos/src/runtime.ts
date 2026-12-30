import {
  type RuntimeOwnerRef,
  type DeviceBinding,
  type RuntimeOperationFact,
  PLATFORM_RUNTIME_REASONS,
  localRuntimeOwner,
  unavailableFact,
  whenAdmitted,
} from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  applicationLifecycleOperationFacts,
  availableApplicationLifecycleOperations,
  type ApplicationLifecycleRuntimeOperations,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { backRuntimeOperationFacts } from '@agent-device/contracts/back-runtime';
import { elementTextRuntimeOperationFacts } from '@agent-device/contracts/element-text-runtime';
import { focusRuntimeOperationFacts } from '@agent-device/contracts/focus-runtime';
import { TARGET_AUTHORED_DRAG_UNSUPPORTED_HINT } from '@agent-device/contracts/gesture-admission';
import { gestureRuntimeOperationFacts } from '@agent-device/contracts/gesture-runtime';
import { scrollRuntimeOperationFacts } from '@agent-device/contracts/scroll-runtime';
import { bindLocalInteractorOperationSet } from '@agent-device/contracts/local-interactor-operation-set';
import { alertRuntimeOperationFacts } from '@agent-device/contracts/alert-runtime';
import { appEventRuntimeOperationFacts } from '@agent-device/contracts/app-event-runtime';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import { systemButtonRuntimeOperationFacts } from '@agent-device/contracts/system-button-runtime';
import { clipboardRuntimeOperationFacts } from '@agent-device/contracts/clipboard-runtime';
import { keyboardRuntimeOperationFacts } from '@agent-device/contracts/keyboard-runtime';
import { voiceOverRuntimeOperationFacts } from '@agent-device/contracts/voiceover-runtime';
import { orientationRuntimeOperationFacts } from '@agent-device/contracts/orientation-runtime';
import {
  audioProbeRuntimeOperationFacts,
  microphoneUnsupportedOnPlatform,
} from '@agent-device/contracts/audio-probe-runtime';
import { perfRuntimeOperationFacts } from '@agent-device/contracts/perf-runtime';
import {
  screenshotRuntimeOperationFacts,
  defaultCaptureOnly,
} from '@agent-device/contracts/screenshot-runtime';
import { selectorObservationRuntimeOperationFacts } from '@agent-device/contracts/selector-observation-runtime';
import {
  bindLocalSnapshotInteractor,
  snapshotRuntimeOperationFacts,
} from '@agent-device/contracts/snapshot-runtime';
import { tvRemoteRuntimeOperationFacts } from '@agent-device/contracts/tv-remote-runtime';
import { typeTextRuntimeOperationFacts } from '@agent-device/contracts/type-text-runtime';
import { touchRuntimeOperationFacts } from '@agent-device/contracts/touch-runtime';
import { viewportRuntimeOperationFacts } from '@agent-device/contracts/viewport-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createHarmonyAppLogRuntime } from './logs/runtime.ts';
import { createHarmonyPerfOperations } from './perf/runtime.ts';
import {
  createHarmonyRecordingHost,
  createHarmonyScreenRecordingOperations,
  harmonyScreenRecordingFacts,
} from './recording/runtime.ts';
import { probeHarmonyForegroundBundle, readHarmonyAppState } from './app-state.ts';
import type { HarmonyToolbox } from './toolbox.ts';
import type { HarmonyHdcRunner } from './hdc.ts';
import { requireHarmonyPlainLaunchArgs, verifyHarmonyOpenForeground } from './app-lifecycle.ts';
import {
  bindLocalDirectApplicationLifecycle,
  type DirectApplicationLifecycleParams,
  type LocalApplicationLifecycleInteractorResolver,
} from '@agent-device/contracts/application-lifecycle-interaction';
import {
  createHarmonyAppDeploymentOperations,
  harmonyAppDeploymentFacts,
} from './deployment/runtime.ts';

const elementTextUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'HarmonyOS reads element text from the captured tree only.',
);
/** Focus is available on the two HarmonyOS target kinds HDC can drive. */
const focusKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'focus is supported on HarmonyOS emulators and physical devices.',
);
const available = Object.freeze({ available: true } as const);
const unavailable = unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason);
const appStateUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'HarmonyOS appstate is supported only for HarmonyOS emulators and devices.',
);
const prepareUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Apple runner preparation is supported only for Apple targets.',
);

const lifecycleAvailable = Object.freeze({ available: true } as const);
const openTargetKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'open is supported only for HarmonyOS emulators and devices.',
);
const closeTargetKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'close is supported only for HarmonyOS emulators and devices.',
);
const portReverseUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Port reverse is supported only by an owning provider runtime.',
);
const snapshotKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'snapshot is supported only for HarmonyOS emulators and devices.',
);
const screenshotKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'screenshot is supported only for HarmonyOS emulators and devices.',
);
const snapshotCustomActionsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Re-run without --actions, or target an iOS simulator or a physical iPhone or iPad.',
);
const viewportUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'viewport resizes web targets only (--platform web).',
);

function harmonyLifecycleFacts(device: DeviceInfo) {
  const openTarget = harmonyOpenTargetFact(device);
  const closeTarget = harmonyCloseTargetFact(device);
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: openTarget,
    prepareApplicationOpen: openTarget,
    openApplication: openTarget,
    applyRuntimeHints: unavailable,
    clearRuntimeHints: unavailable,
    closeApplication: closeTarget,
    finalizeApplicationClose: closeTarget,
    prepareAppleRunner: prepareUnavailable,
    configureProviderPortReverse: portReverseUnavailable,
  });
}

/**
 * The HarmonyOS lifecycle binding: the shared direct dispatch, plus a foreground verification
 * after each open. `aa start` reports an accepted launch, not a visible app, so the verification
 * turns a launch that a lock screen kept invisible into a typed fact on the outcome.
 */
function harmonyOpenVerifiedLifecycle(params: {
  host: { resolve: LocalApplicationLifecycleInteractorResolver };
  hdc: HarmonyHdcRunner;
  device: DeviceInfo;
  signal: AbortSignal;
  readForegroundBundle?: DirectApplicationLifecycleParams['readForegroundBundle'];
}): ApplicationLifecycleRuntimeOperations {
  const direct = bindLocalDirectApplicationLifecycle({
    owner: 'HarmonyOS',
    openTargetIdentity: 'bundle-id',
    host: params.host,
    device: params.device,
    signal: params.signal,
    readForegroundBundle: params.readForegroundBundle,
  });
  return {
    ...direct,
    openApplication: async (input) => {
      requireHarmonyPlainLaunchArgs(input.execution.launchArgs);
      return await verifyHarmonyOpenForeground(
        params.hdc,
        input,
        await direct.openApplication(input),
        params.device,
        params.signal,
      );
    },
  };
}

function harmonyOpenTargetFact(device: DeviceInfo) {
  return device.kind === 'emulator' || device.kind === 'device'
    ? lifecycleAvailable
    : openTargetKindUnavailable;
}

function harmonyCloseTargetFact(device: DeviceInfo) {
  return device.kind === 'emulator' || device.kind === 'device'
    ? lifecycleAvailable
    : closeTargetKindUnavailable;
}

const gestureKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'Gestures are supported on HarmonyOS emulators and physical devices.',
);
/**
 * hdc synthesizes one contact. The retired admission refused two-contact synthesis on every
 * platform that is neither Android nor Apple, with no hint — that is this cell.
 */
const multiTouchUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
);
const targetAuthoredDragUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  TARGET_AUTHORED_DRAG_UNSUPPORTED_HINT,
);

function harmonyGestureFact(device: DeviceInfo): RuntimeOperationFact {
  return device.kind === 'emulator' || device.kind === 'device'
    ? available
    : gestureKindUnavailable;
}

function harmonyFocusFact(device: DeviceInfo): RuntimeOperationFact {
  return device.kind === 'emulator' || device.kind === 'device' ? available : focusKindUnavailable;
}

/** Public orientation and TV-remote operations are not supported by the HarmonyOS owner. */
const harmonyPlatformLeafUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
);
const harmonySettingUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'HarmonyOS supports settings clear-app-state only.',
);

/** Android's live IME status read has no HarmonyOS counterpart (parity with the retired leaf,
 * which rejected `status`/`get` on every non-Android family). */
const harmonyKeyboardStatusUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'keyboard status/get is not available through the public HarmonyOS HDC API; use keyboard dismiss or enter',
);

const audioProbeUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'audio is supported for web browser sessions, macOS sessions, iOS simulators, and Android emulators on macOS hosts',
);

export function createHarmonyPlatformRuntime(
  host: PlatformRuntimeHost,
  toolbox: HarmonyToolbox,
  owner: RuntimeOwnerRef = localRuntimeOwner('harmonyos'),
  ownsDevice: PlatformRuntimeOwner['ownsDevice'] = (device) => device.platform === 'harmonyos',
): PlatformRuntimeOwner {
  const appLogs = createHarmonyAppLogRuntime(host, toolbox, owner);
  const inspectFacts = async (device: Parameters<typeof appLogs.inspectFacts>[0]) => {
    const logs = await appLogs.inspectFacts(device);
    const deployment = harmonyAppDeploymentFacts(device);
    const recordingFacts = harmonyScreenRecordingFacts(device);
    return Object.freeze({
      device: logs.device,
      operations: {
        ...logs.operations,
        ...deployment,
        appState: device.kind === 'simulator' ? appStateUnavailable : available,
        networkDump: unavailable,
        screenRecordingStart: recordingFacts,
        screenRecordingReattach: recordingFacts,
        screenRecordingCleanup: recordingFacts,
        accessibilityAudit: unavailableFact(
          PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
        ),
        ...snapshotRuntimeOperationFacts({
          capture:
            device.kind === 'emulator' || device.kind === 'device'
              ? available
              : snapshotKindUnavailable,
          customActions: snapshotCustomActionsUnavailable,
          withoutActiveApp:
            device.kind === 'emulator' || device.kind === 'device'
              ? available
              : snapshotKindUnavailable,
        }),
        ...screenshotRuntimeOperationFacts({
          capture:
            device.kind === 'emulator' || device.kind === 'device'
              ? available
              : screenshotKindUnavailable,
        }),
        // No native text reading: every text wait on this owner polls the canonical tree. No live
        // selector read either: the off-screen guard refuses on the capture's verdict unchanged.
        ...selectorObservationRuntimeOperationFacts({
          findText: snapshotKindUnavailable,
          querySelector: snapshotKindUnavailable,
        }),
        ...viewportRuntimeOperationFacts({ setViewport: viewportUnavailable }),
        ...focusRuntimeOperationFacts({ focus: harmonyFocusFact(device) }),
        // Gestures share focus's HDC-driven kind cell; only the two tiers HDC cannot synthesize
        // are refused.
        ...gestureRuntimeOperationFacts({
          unsupported: gestureKindUnavailable,
          plan: harmonyGestureFact(device),
          directionalFling: harmonyGestureFact(device),
          multiTouch: multiTouchUnavailable,
          targetAuthoredDrag: targetAuthoredDragUnavailable,
          viewport: harmonyGestureFact(device),
        }),
        ...scrollRuntimeOperationFacts({ scroll: harmonyGestureFact(device) }),
        // Text entry shares focus's cell: hdc drives both on the same two kinds.
        ...typeTextRuntimeOperationFacts({ type: harmonyFocusFact(device) }),
        ...touchRuntimeOperationFacts({
          unsupported: unavailable,
          tap: harmonyFocusFact(device),
          longPress: harmonyFocusFact(device),
          fill: harmonyFocusFact(device),
        }),
        // HarmonyOS has no point-read tool: `get` answers from the captured tree, which is what
        // the legacy dispatch already did after its Apple-runner attempt failed.
        ...elementTextRuntimeOperationFacts({ readTextAtPoint: elementTextUnavailable }),
        ...backRuntimeOperationFacts({ back: harmonyFocusFact(device) }),
        // Home and the app switcher ride the same HDC-driven key input; no other system button
        // has a HarmonyOS control for HDC to press.
        ...systemButtonRuntimeOperationFacts({
          unsupported: harmonyPlatformLeafUnavailable,
          home: harmonyFocusFact(device),
          appSwitcher: harmonyFocusFact(device),
        }),
        // HarmonyOS devices have no foldable hinge control for HDC to pose.
        setFoldPose: harmonyPlatformLeafUnavailable,
        // HDC has no telephony control to simulate a call or text message.
        sendTelephonyEvent: harmonyPlatformLeafUnavailable,
        pullDebugCrashes: unavailableFact(
          PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
          'debug crashes targets physical iOS devices.',
        ),
        // HarmonyOS has no trigger-app-event implementation.
        ...appEventRuntimeOperationFacts({ triggerAppEvent: harmonyPlatformLeafUnavailable }),
        ...settingsRuntimeOperationFacts({
          target: harmonyFocusFact(device),
          unsupported: harmonySettingUnavailable,
          write: { 'clear-app-state': available },
        }),
        // HarmonyOS exposes no alert automation operation.
        ...alertRuntimeOperationFacts({
          read: harmonyPlatformLeafUnavailable,
          wait: harmonyPlatformLeafUnavailable,
          accept: harmonyPlatformLeafUnavailable,
          dismiss: harmonyPlatformLeafUnavailable,
        }),
        ...orientationRuntimeOperationFacts({ orientation: harmonyPlatformLeafUnavailable }),
        ...tvRemoteRuntimeOperationFacts({ tvRemote: harmonyPlatformLeafUnavailable }),
        // HDC drives dismissal and the enter key; any other keyboard operation is a leaf gap.
        ...voiceOverRuntimeOperationFacts(harmonyPlatformLeafUnavailable),
        ...keyboardRuntimeOperationFacts({
          unsupported: harmonyPlatformLeafUnavailable,
          status: harmonyKeyboardStatusUnavailable,
          dismiss: harmonyFocusFact(device),
          enter: harmonyFocusFact(device),
        }),
        // HarmonyOS exposes no clipboard automation operation.
        ...clipboardRuntimeOperationFacts({ unsupported: harmonyPlatformLeafUnavailable }),
        ...audioProbeRuntimeOperationFacts({
          microphone: microphoneUnsupportedOnPlatform,
          capture: audioProbeUnavailable,
          query: audioProbeUnavailable,
        }),
        ...perfRuntimeOperationFacts({
          frames: harmonyFocusFact(device),
          memorySample: harmonyFocusFact(device),
          memorySnapshot: harmonyFocusFact(device),
          nativeCapture: harmonyPlatformLeafUnavailable,
          profileReport: harmonyPlatformLeafUnavailable,
        }),
        ensureReady: available,
        bootTarget: unavailable,
        bootTargetHeadless: unavailable,
        listApps: available,
        ...harmonyLifecycleFacts(device),
        shutdownTarget: unavailable,
      },
    });
  };
  return Object.freeze({
    owner,
    ownsDevice,
    inspectFacts,
    bind: async (request) => {
      const logs = await appLogs.bind(request);
      const facts = await inspectFacts(request.device);
      const recordingFacts = facts.operations.screenRecordingStart;
      return Object.freeze({
        device: logs.device,
        owner,
        facts,
        operations: Object.freeze({
          ...logs.operations,
          ...createHarmonyAppDeploymentOperations({
            toolbox,
            device: request.device,
            signal: request.scope.signal,
          }),
          ...(facts.operations.appState.available
            ? {
                appState: async () =>
                  await readHarmonyAppState(toolbox.hdc, request.device, request.scope.signal),
              }
            : {}),
          ensureReady: async () => ({ ...request.device, booted: true }),
          ...(recordingFacts.available
            ? createHarmonyScreenRecordingOperations({
                host: createHarmonyRecordingHost(host, toolbox),
                device: request.device,
                owner,
                signal: request.scope.signal,
              })
            : {}),
          ...(facts.operations.captureSnapshot.available
            ? bindLocalSnapshotInteractor({
                device: request.device,
                signal: request.scope.signal,
                resolveInteractor: host.localInteractors.resolve,
              })
            : {}),
          ...bindLocalInteractorOperationSet({
            device: request.device,
            signal: request.scope.signal,
            resolveInteractor: host.localInteractors.resolve,
            facts: facts.operations,
            captureCapabilities: defaultCaptureOnly('a HarmonyOS device captures through hdc'),
            pause: async (milliseconds) =>
              await host.clock.sleep(milliseconds, request.scope.signal),
          }),
          ...whenAdmitted(facts.operations.perfFrames, () =>
            createHarmonyPerfOperations({
              hdc: toolbox.hdc,
              device: request.device,
            }),
          ),
          listApps: async (input: { device: DeviceInfo; filter: 'all' | 'user-installed' }) => {
            request.scope.signal.throwIfAborted();
            const { listHarmonyApps } = await import('./app-lifecycle.ts');
            return (
              await listHarmonyApps(toolbox.hdc, input.device, input.filter, {
                signal: request.scope.signal,
              })
            ).map((app) => ({ id: app.package, name: app.name }));
          },
          ...availableApplicationLifecycleOperations(
            harmonyOpenVerifiedLifecycle({
              hdc: toolbox.hdc,
              host: host.localInteractors,
              device: request.device,
              signal: request.scope.signal,
              readForegroundBundle: (signal, requestDeadlineAtMs) =>
                probeHarmonyForegroundBundle(toolbox.hdc, request.device, signal, {
                  deadlineAtMs: requestDeadlineAtMs,
                }),
            }),
            facts.operations,
          ),
        }),
        [Symbol.asyncDispose]: async () => await logs[Symbol.asyncDispose](),
      }) satisfies DeviceBinding<PlatformRuntimeOperations>;
    },
    shutdown: async () => await appLogs.shutdown(),
  });
}
