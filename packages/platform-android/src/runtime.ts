import { isRequestCanceledError } from '@agent-device/kernel/errors';
import { apksimInstance } from './apksim/control.ts';
import { apksimProcesses } from './apksim/lifecycle.ts';
import { apksimFacts, bindApksim } from './apksim/runtime.ts';
import type { EnsureReadyInput } from '@agent-device/contracts/device-readiness-runtime';
import type {
  AppStateRuntimeInput,
  AppStateRuntimeResult,
} from '@agent-device/contracts/app-state-runtime';
import type { NetworkDumpInput } from '@agent-device/contracts/network-runtime';
import {
  type DeviceBinding,
  type RuntimeFacts,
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
} from '@agent-device/contracts/application-lifecycle-runtime';
import { elementTextRuntimeOperationFacts } from '@agent-device/contracts/element-text-runtime';
import { focusRuntimeOperationFacts } from '@agent-device/contracts/focus-runtime';
import {
  ANDROID_TV_MULTI_TOUCH_UNSUPPORTED_HINT,
  TARGET_AUTHORED_DRAG_UNSUPPORTED_HINT,
} from '@agent-device/contracts/gesture-admission';
import { gestureRuntimeOperationFacts } from '@agent-device/contracts/gesture-runtime';
import { scrollRuntimeOperationFacts } from '@agent-device/contracts/scroll-runtime';
import { audioProbeRuntimeOperationFacts } from '@agent-device/contracts/audio-probe-runtime';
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
import { typeTextRuntimeOperationFacts } from '@agent-device/contracts/type-text-runtime';
import { touchRuntimeOperationFacts } from '@agent-device/contracts/touch-runtime';
import { viewportRuntimeOperationFacts } from '@agent-device/contracts/viewport-runtime';
import { backRuntimeOperationFacts } from '@agent-device/contracts/back-runtime';
import { alertRuntimeOperationFacts } from '@agent-device/contracts/alert-runtime';
import { appEventRuntimeOperationFacts } from '@agent-device/contracts/app-event-runtime';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import {
  androidHardwareButtonFacts,
  systemButtonRuntimeOperationFacts,
} from '@agent-device/contracts/system-button-runtime';
import { clipboardRuntimeOperationFacts } from '@agent-device/contracts/clipboard-runtime';
import { bindLocalInteractorOperationSet } from '@agent-device/contracts/local-interactor-operation-set';
import { keyboardRuntimeOperationFacts } from '@agent-device/contracts/keyboard-runtime';
import { voiceOverRuntimeOperationFacts } from '@agent-device/contracts/voiceover-runtime';
import { orientationRuntimeOperationFacts } from '@agent-device/contracts/orientation-runtime';
import { tvRemoteRuntimeOperationFacts } from '@agent-device/contracts/tv-remote-runtime';
import { isAndroidAppSimulator, type DeviceInfo } from '@agent-device/kernel/device';
import type { AndroidSetting } from './settings.ts';
import { createHostAudioProbeCaptureOperations } from '@agent-device/capture-kit';
import { androidFoldableFacts, createAndroidFoldableOperations } from './foldable/runtime.ts';
import { androidTelephonyFacts, createAndroidTelephonyOperations } from './telephony/runtime.ts';
import { androidAudioProbeCaptureFact } from './audio-runtime.ts';
import {
  androidClipboardRuntimeFact,
  clipboardReadProbeFailed,
  clipboardReadSetupFailed,
  clipboardReadRouteUnavailable,
  clipboardShellUnavailable,
} from './clipboard-shell-response.ts';
import { createAndroidPerfOperations } from './perf/runtime.ts';
import { createAndroidAppLogRuntime } from './logs/runtime.ts';
import { dumpAndroidNetworkTraffic } from './network/runtime.ts';
import { bindAndroidScreenRecordingRuntime } from './recording/runtime.ts';
import { ensureAndroidReady } from './readiness/runtime.ts';
import { readAndroidAppStateWithExecutor } from './app-state.ts';
import { bindAndroidApplicationLifecycle } from './lifecycle.ts';
import type { AndroidClipboardShellSupport } from '@agent-device/contracts/android-clipboard-support';
import {
  androidAppDeploymentFacts,
  createAndroidAppDeploymentOperations,
} from './deployment/runtime.ts';

const owner = localRuntimeOwner('android');
const available = Object.freeze({ available: true } as const);
const elementTextKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
);
const androidSettingUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Run `agent-device settings --help` for the settings each target serves.',
);
/**
 * Parity with the retired `focus` capability bucket (`{ emulator, device, unknown }`): every
 * Android kind drives touch through adb except the synthetic `simulator` row, which has no device.
 */
const focusKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'focus is supported on Android emulators and physical devices.',
);
/** adb drives keyboard actions on the same two kinds it drives everything else. */
const keyboardKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'keyboard actions are supported on Android emulators and physical devices.',
);
const hoverUnavailable = unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason);
/**
 * `home`, `app-switcher`, and the three `hardware-button` keys are the system buttons
 * `input keyevent` can press. Any other (the iPhone Action Button today) is hardware with no
 * Android key event behind it, so there is no adb path to admit even on the kinds every other
 * Android cell admits.
 */
const systemButtonUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Android has no key event for this system button.',
);
/** The emulator console's accelerometer override is the only shake control adb reaches. */
const shakeKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'shake overrides the accelerometer through the Android emulator console; a physical device has no console, so shake it by hand.',
);
/** Shake is a handheld gesture, and the accelerometer override is unverified on a TV image. */
const shakeTvUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'shake is supported on Android phone and tablet emulators only.',
);
function androidShakeFact(device: DeviceInfo): RuntimeOperationFact {
  if (device.kind !== 'emulator') return shakeKindUnavailable;
  return device.target === 'tv' ? shakeTvUnavailable : available;
}
const lockScreenKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'lock-screen is supported on Android emulators and physical devices.',
);
/** An Android TV image shows no keyguard, so there is no lock state to verify. */
const lockScreenTvUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'lock-screen is supported on Android phones and tablets only.',
);
function androidLockScreenFact(device: DeviceInfo): RuntimeOperationFact {
  if (device.kind === 'simulator') return lockScreenKindUnavailable;
  return device.target === 'tv' ? lockScreenTvUnavailable : available;
}
const headlessUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'Headless boot is supported only for Android emulators.',
);
const appStateUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'Android appstate is supported only for Android emulators and devices.',
);
const prepareUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Apple runner preparation is supported only for Apple targets.',
);
const openTargetUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'open is supported only for Android emulators and devices.',
);
const closeTargetUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'close is supported only for Android emulators and devices.',
);
const runtimeHintsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'Runtime hints are supported only for Android emulators and devices.',
);
const portReverseUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Port reverse is supported only by an owning provider runtime.',
);
const shutdownKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'shutdown is supported only for Apple simulators and Android emulators.',
);
const screenshotKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'screenshot is supported only for Android emulators and devices.',
);
const snapshotKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'snapshot is supported only for Android emulators and devices.',
);
const snapshotCustomActionsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Re-run without --actions, or target an iOS simulator.',
);
const viewportUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'viewport resizes web targets only (--platform web).',
);
const audioQueryUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'the stateless audio page probe is a web-session operation; Android targets use the host capture.',
);

function androidLifecycleFacts(device: DeviceInfo) {
  const openTarget = androidOpenTargetFact(device);
  const closeTarget = androidCloseTargetFact(device);
  const runtimeHints = androidRuntimeHintsFact(device);
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: openTarget,
    prepareApplicationOpen: openTarget,
    openApplication: openTarget,
    applyRuntimeHints: runtimeHints,
    clearRuntimeHints: runtimeHints,
    closeApplication: closeTarget,
    finalizeApplicationClose: closeTarget,
    prepareAppleRunner: prepareUnavailable,
    configureProviderPortReverse: portReverseUnavailable,
  });
}

function androidOpenTargetFact(device: DeviceInfo) {
  return device.kind === 'emulator' || device.kind === 'device' ? available : openTargetUnavailable;
}

function androidCloseTargetFact(device: DeviceInfo) {
  return device.kind === 'emulator' || device.kind === 'device'
    ? available
    : closeTargetUnavailable;
}

function androidRuntimeHintsFact(device: DeviceInfo) {
  return device.kind === 'emulator' || device.kind === 'device'
    ? available
    : runtimeHintsUnavailable;
}

const gestureKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'Gestures are supported on Android emulators and physical devices.',
);
const androidTvMultiTouchUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  ANDROID_TV_MULTI_TOUCH_UNSUPPORTED_HINT,
);
const androidTvDragUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  TARGET_AUTHORED_DRAG_UNSUPPORTED_HINT,
);

/**
 * A TV target has no touch input at all, which is the one Android gate the retired admission
 * carried — it applied to two-contact synthesis and to target-authored drag, never to a plain
 * one-contact fling or pan (the D-pad adapter executes those).
 */
function androidTouchTargetFact(device: DeviceInfo, refusal: RuntimeOperationFact) {
  if (device.kind === 'simulator') return gestureKindUnavailable;
  return device.target === 'tv' ? refusal : available;
}

function androidGestureFact(device: DeviceInfo) {
  return device.kind === 'simulator' ? gestureKindUnavailable : available;
}

/** adb drives every interaction cell the same way; only the synthetic `simulator` row lacks a device. */
function androidTouchFact(device: DeviceInfo) {
  return device.kind === 'simulator' ? focusKindUnavailable : available;
}

/**
 * `probe-failed` covers both ways this owner can end up without an answer: the probe ran and could
 * not reach the device, or the host exposes no probe at all. Neither is evidence of support, and
 * both refuse rather than guess.
 */
async function probeClipboardShellSupport(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
): Promise<AndroidClipboardShellSupport> {
  const probe = host.androidTools?.probeClipboardShellSupport;
  if (!probe) return 'probe-failed';
  return await probe.call(host.androidTools, device);
}

const tvRemoteUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'tv-remote is supported only on Android TV targets.',
);
/**
 * Parity with the retired `androidPlugin` closure: the TV-target gate, whose hint fired
 * regardless of device kind (the closure never distinguished the synthetic `simulator` row from
 * a real non-TV device), so both refuse with the identical hint text.
 */
function androidTvRemoteFact(device: DeviceInfo): RuntimeOperationFact {
  return device.kind !== 'simulator' && device.target === 'tv' ? available : tvRemoteUnavailable;
}

export function createAndroidPlatformRuntime(host: PlatformRuntimeHost): PlatformRuntimeOwner {
  const processes = apksimProcesses();
  const appLogs = createAndroidAppLogRuntime(host, processes);
  /**
   * `cmd clipboard` is not implemented on every Android build, and the write leg rides it. The
   * retired capability bucket admitted the clipboard on every real Android kind and the leaf
   * discovered the refusal only once a write had already run — a device `capabilities` advertised
   * and execution then rejected. ADR 0019 §2 requires the opposite, so support is a fact, and the
   * fact needs a probe.
   *
   * Cached per device for this owner's lifetime: a build's shell command set cannot change while
   * the device is up, and admission would otherwise pay an adb round trip per request.
   */
  const clipboardShell = new Map<string, AndroidClipboardShellSupport>();
  const clipboardWriteFact = async (device: DeviceInfo): Promise<RuntimeOperationFact> => {
    if (device.kind === 'simulator') return clipboardShellUnavailable;
    const support =
      clipboardShell.get(device.id) ?? (await probeClipboardShellSupport(host, device));
    // Only a definitive answer is worth keeping: a build's shell command set cannot change while
    // the device is up, but a failed probe says nothing about the build and must not become a
    // verdict this owner repeats for the rest of its life.
    if (support !== 'probe-failed') clipboardShell.set(device.id, support);
    return androidClipboardRuntimeFact(support);
  };
  const clipboardReadFact = async (
    device: DeviceInfo,
    check: 'live' | 'bound',
  ): Promise<RuntimeOperationFact> => {
    if (device.kind === 'simulator') return clipboardReadRouteUnavailable;
    const support = await host.androidTools
      ?.probeClipboardRead?.(device, check)
      .catch((error: unknown) => {
        if (isRequestCanceledError(error)) throw error;
        return 'probe-failed' as const;
      });
    if (support === 'supported') return available;
    if (support === 'probe-failed') return clipboardReadProbeFailed;
    if (support === undefined || support === 'setup-failed') {
      return clipboardReadSetupFailed;
    }
    return clipboardReadRouteUnavailable;
  };
  const inspectAndroidFacts = async (device: DeviceInfo, readCheck?: 'live' | 'bound') => {
    if (isAndroidAppSimulator(device)) return apksimFacts(device);
    const logs = await appLogs.inspectFacts(device);
    const deployment = androidAppDeploymentFacts(device);
    const clipboardWriteCell = await clipboardWriteFact(device);
    const clipboardReadCell = readCheck
      ? await clipboardReadFact(device, readCheck)
      : clipboardReadRouteUnavailable;
    return Object.freeze({
      device: logs.device,
      operations: {
        ...logs.operations,
        ...deployment,
        appState: device.kind === 'simulator' ? appStateUnavailable : available,
        networkDump: available,
        screenRecordingStart: available,
        screenRecordingReattach: available,
        screenRecordingCleanup: available,
        accessibilityAudit: unavailableFact(
          PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
        ),
        ...snapshotRuntimeOperationFacts({
          capture: device.kind === 'simulator' ? snapshotKindUnavailable : available,
          customActions: snapshotCustomActionsUnavailable,
          withoutActiveApp: device.kind === 'simulator' ? snapshotKindUnavailable : available,
        }),
        ...screenshotRuntimeOperationFacts({
          capture: device.kind === 'simulator' ? screenshotKindUnavailable : available,
        }),
        // No native text reading: every text wait on this owner polls the canonical tree. No live
        // selector read either: the off-screen guard refuses on the capture's verdict unchanged.
        ...selectorObservationRuntimeOperationFacts({
          findText: snapshotKindUnavailable,
          querySelector: snapshotKindUnavailable,
        }),
        ...viewportRuntimeOperationFacts({ setViewport: viewportUnavailable }),
        ...focusRuntimeOperationFacts({ focus: androidTouchFact(device) }),
        ...gestureRuntimeOperationFacts({
          unsupported: gestureKindUnavailable,
          plan: androidGestureFact(device),
          directionalFling: androidGestureFact(device),
          multiTouch: androidTouchTargetFact(device, androidTvMultiTouchUnavailable),
          targetAuthoredDrag: androidTouchTargetFact(device, androidTvDragUnavailable),
          viewport: androidGestureFact(device),
          displayDensity: androidGestureFact(device),
        }),
        // `scroll` had no admission beyond its capability bucket, so its cell is that bucket
        // verbatim: every Android kind but the synthetic `simulator` row.
        ...scrollRuntimeOperationFacts({ scroll: androidGestureFact(device) }),
        // Text entry shares focus's cell: adb drives both, and only the synthetic `simulator`
        // row has no device behind it (parity with the retired `type` bucket).
        ...typeTextRuntimeOperationFacts({ type: androidTouchFact(device) }),
        ...touchRuntimeOperationFacts({
          unsupported: focusKindUnavailable,
          tap: androidTouchFact(device),
          longPress: androidTouchFact(device),
          // Hover is not a device-kind gap: no Android kind raises pointer hover state.
          hover: hoverUnavailable,
          fill: androidTouchFact(device),
        }),
        // uiautomator reads text at a point through the same adb path the snapshot uses, so the
        // synthetic `simulator` row is the only Android kind without a live read.
        ...elementTextRuntimeOperationFacts({
          readTextAtPoint: device.kind === 'simulator' ? elementTextKindUnavailable : available,
        }),
        ...backRuntimeOperationFacts({ back: androidTouchFact(device) }),
        // `home` and `app-switcher` are one `input keyevent` each, admitted wherever the retired
        // `ANDROID_ALL` bucket admitted them. The hardware-button keys use the same keyevent path
        // but the shared Android rule gates the target: a TV device refuses and points at
        // `tv-remote`.
        ...systemButtonRuntimeOperationFacts({
          unsupported: systemButtonUnavailable,
          home: androidTouchFact(device),
          appSwitcher: androidTouchFact(device),
          shake: androidShakeFact(device),
          lockScreen: androidLockScreenFact(device),
          unlockScreen: androidLockScreenFact(device),
          lockScreenStatus: androidLockScreenFact(device),
          ...androidHardwareButtonFacts(device),
        }),
        ...androidFoldableFacts(device),
        ...androidTelephonyFacts(device),
        // The deep link opens through `am start`, admitted wherever the retired `ANDROID_ALL`
        // bucket admitted it.
        ...appEventRuntimeOperationFacts({ triggerAppEvent: androidTouchFact(device) }),
        ...settingsRuntimeOperationFacts({
          target: androidTouchFact(device),
          unsupported: androidSettingUnavailable,
          write: {
            wifi: available,
            bluetooth: available,
            airplane: available,
            'mobile-data': available,
            'keep-awake': available,
            location: available,
            animations: available,
            appearance: available,
            'text-size': available,
            timezone: available,
            locale: available,
            fingerprint: available,
            'clear-app-state': available,
            permission: available,
          } satisfies Record<AndroidSetting, RuntimeOperationFact>,
          read: { 'text-size': available, dnd: available },
        }),
        // R59: Android reads alerts out of the same accessibility dump every interaction cell
        // depends on and presses their buttons with the same `input tap`, so all four legs take
        // that cell — the retired `ANDROID_ALL` bucket verbatim.
        ...alertRuntimeOperationFacts({
          read: androidTouchFact(device),
          wait: androidTouchFact(device),
          accept: androidTouchFact(device),
          dismiss: androidTouchFact(device),
        }),
        ...orientationRuntimeOperationFacts({
          orientation: androidTouchFact(device),
          unlock: androidTouchFact(device),
        }),
        ...tvRemoteRuntimeOperationFacts({ tvRemote: androidTvRemoteFact(device) }),
        // The only owner with a live IME status read; dismiss/enter share every other
        // interaction cell's kind gate (parity with the retired `keyboard` bucket).
        ...voiceOverRuntimeOperationFacts(
          unavailableFact(
            PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
            'VoiceOver requires an Apple runner on iOS or iPadOS 27 or later.',
          ),
        ),
        ...keyboardRuntimeOperationFacts({
          unsupported: keyboardKindUnavailable,
          status: androidTouchFact(device),
          dismiss: androidTouchFact(device),
          enter: androidTouchFact(device),
        }),
        // Read and write ride separate routes (#2685): the write rides `cmd clipboard`, admitted
        // only on a build whose clipboard service implements it; the read rides the test IME and is
        // admitted only while that IME is this device's active input method.
        ...clipboardRuntimeOperationFacts({
          unsupported: clipboardWriteCell.available
            ? clipboardShellUnavailable
            : clipboardWriteCell,
          read: clipboardReadCell,
          write: clipboardWriteCell,
        }),
        ...audioProbeRuntimeOperationFacts({
          capture: androidAudioProbeCaptureFact(device),
          query: audioQueryUnavailable,
        }),
        ...perfRuntimeOperationFacts({
          frames: androidTouchFact(device),
          memorySample: androidTouchFact(device),
          memorySnapshot: androidTouchFact(device),
          nativeCapture: androidTouchFact(device),
          profileReport: androidTouchFact(device),
        }),
        pullDebugCrashes: unavailableFact(
          PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
          'debug crashes targets physical iOS devices.',
        ),
        ensureReady: available,
        bootTarget: available,
        bootTargetHeadless: device.kind === 'emulator' ? available : headlessUnavailable,
        listApps: available,
        ...androidLifecycleFacts(device),
        shutdownTarget: device.kind === 'emulator' ? available : shutdownKindUnavailable,
      },
    });
  };
  return Object.freeze({
    owner,
    ownsDevice: (device) => device.platform === 'android',
    inspectFacts: (device, requested) =>
      inspectAndroidFacts(device, requested?.includes('readClipboard') ? 'live' : undefined),
    bind: async (request) => {
      const logs = await appLogs.bind(request);
      const instance = isAndroidAppSimulator(request.device) && apksimInstance(request.device.id);
      if (instance) return bindApksim(request, instance, processes, logs.operations);
      // Binding publishes all operations. Each clipboard read checks the live IME at dispatch.
      const facts = await inspectAndroidFacts(request.device, 'bound');
      const recording = await bindAndroidScreenRecordingRuntime({
        host,
        device: request.device,
        owner,
        signal: request.scope.signal,
      });
      return Object.freeze({
        device: logs.device,
        owner,
        facts,
        operations: Object.freeze({
          ...logs.operations,
          ...createAndroidAppDeploymentOperations({
            host,
            device: request.device,
            signal: request.scope.signal,
          }),
          ...(facts.operations.appState.available
            ? {
                appState: async (input?: AppStateRuntimeInput): Promise<AppStateRuntimeResult> => {
                  request.scope.signal.throwIfAborted();
                  const { appBundleId, launchedAtMs } = input ?? {};
                  if (appBundleId && launchedAtMs !== undefined) {
                    const { readAndroidLaunchEnded } = await import('./launch-ended.ts');
                    const { readAndroidLaunchCrashDialog } =
                      await import('./launch-crash-dialog.ts');
                    const launch = { packageName: appBundleId, launchedAtMs };
                    const { signal } = request.scope;
                    const ended =
                      (await readAndroidLaunchEnded(request.device, launch, signal)) ||
                      (await readAndroidLaunchCrashDialog(request.device, launch, signal));
                    return ended ? { applicationState: 'notRunning' } : {};
                  }
                  const { runAndroidAdb } = await import('./adb.ts');
                  return await readAndroidAppStateWithExecutor(
                    async (args, options) =>
                      await runAndroidAdb(request.device, args, {
                        ...options,
                        signal: request.scope.signal,
                      }),
                    request.scope.signal,
                  );
                },
              }
            : {}),
          networkDump: async (input: NetworkDumpInput) =>
            await dumpAndroidNetworkTraffic(host, request.device, input, request.scope.signal),
          ...recording,
          ...whenAdmitted(facts.operations.audioProbeStart, () =>
            createHostAudioProbeCaptureOperations({
              host: host.audioProbe.hostCapture,
              device: request.device,
              owner,
            }),
          ),
          ...whenAdmitted(facts.operations.perfFrames, () =>
            createAndroidPerfOperations({
              resolveHost: () => host.perf.android,
              device: request.device,
              owner,
            }),
          ),
          ...androidInteractionOperations(host, request, facts),
          ...createAndroidFoldableOperations({
            device: request.device,
            signal: request.scope.signal,
          }),
          ...createAndroidTelephonyOperations({
            device: request.device,
            signal: request.scope.signal,
          }),
          ensureReady: async (input: EnsureReadyInput) =>
            await ensureAndroidReady(
              host,
              request.device,
              { ...input, headless: false },
              request.scope.signal,
            ),
          bootTarget: async (input: EnsureReadyInput) =>
            await ensureAndroidReady(
              host,
              request.device,
              { ...input, headless: false },
              request.scope.signal,
            ),
          ...(facts.operations.bootTargetHeadless.available
            ? {
                bootTargetHeadless: async (input: EnsureReadyInput) =>
                  await ensureAndroidReady(
                    host,
                    request.device,
                    { ...input, headless: true },
                    request.scope.signal,
                  ),
              }
            : {}),
          listApps: async (input: { device: DeviceInfo; filter: 'all' | 'user-installed' }) => {
            request.scope.signal.throwIfAborted();
            const { listAndroidApps } = await import('./app-lifecycle.ts');
            return (await listAndroidApps(input.device, input.filter)).map((app) => ({
              id: app.package,
              name: app.name,
            }));
          },
          ...availableApplicationLifecycleOperations(
            bindAndroidApplicationLifecycle({
              host,
              device: request.device,
              signal: request.scope.signal,
            }),
            facts.operations,
          ),
          ...(facts.operations.shutdownTarget.available
            ? {
                shutdownTarget: async () =>
                  await host.deviceShutdown.android.shutdownTarget(
                    request.device,
                    request.scope.signal,
                  ),
              }
            : {}),
        }),
        [Symbol.asyncDispose]: async () => await logs[Symbol.asyncDispose](),
      }) satisfies DeviceBinding<PlatformRuntimeOperations>;
    },
    shutdown: async () => {
      await Promise.all([processes.shutdown(), appLogs.shutdown()]);
    },
  });
}

/**
 * The interactor-backed operations, each independently gated by its own admitted fact. Extracted
 * for the same reason the Linux owner extracts its own: `bind` composes owners, it does not read
 * facts one ternary at a time.
 */
function androidInteractionOperations(
  host: PlatformRuntimeHost,
  request: Parameters<PlatformRuntimeOwner['bind']>[0],
  facts: RuntimeFacts<PlatformRuntimeOperations>,
): Partial<DeviceBinding<PlatformRuntimeOperations>['operations']> {
  const resolver = {
    device: request.device,
    signal: request.scope.signal,
    resolveInteractor: host.localInteractors.resolve,
  };
  return {
    ...(facts.operations.captureSnapshot.available ? bindLocalSnapshotInteractor(resolver) : {}),
    ...bindLocalInteractorOperationSet({
      ...resolver,
      facts: facts.operations,
      captureCapabilities: defaultCaptureOnly('an Android device captures through adb'),
      pause: async (milliseconds) => await host.clock.sleep(milliseconds, request.scope.signal),
    }),
  };
}
