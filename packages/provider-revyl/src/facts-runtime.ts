import { deviceShape, type DeviceInfo } from '@agent-device/kernel/device';
import {
  OPEN_LAUNCH_ARGUMENTS_SUBJECT,
  applicationLifecycleOperationFacts,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { elementTextRuntimeOperationFacts } from '@agent-device/contracts/element-text-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import {
  type RuntimeFacts,
  type RuntimeOperationFact,
  unavailableFact,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import { screenshotRuntimeOperationFacts } from '@agent-device/contracts/screenshot-runtime';
import { selectorObservationRuntimeOperationFacts } from '@agent-device/contracts/selector-observation-runtime';
import { snapshotRuntimeOperationFacts } from '@agent-device/contracts/snapshot-runtime';
import { viewportRuntimeOperationFacts } from '@agent-device/contracts/viewport-runtime';
import { audioProbeRuntimeOperationFacts } from '@agent-device/contracts/audio-probe-runtime';
import { perfRuntimeOperationFacts } from '@agent-device/contracts/perf-runtime';
import { isSupportedRevylRuntimeDevice } from './device.ts';
import {
  available,
  liveSessionUnavailable,
  revylInteractionOperationFacts,
  revylNavigationOperationFacts,
  revylSettingsOperationFacts,
  revylUnsupportedOperationFacts,
  REVYL_FOLD_UNAVAILABLE,
  REVYL_PUSH_UNAVAILABLE,
  REVYL_TELEPHONY_UNAVAILABLE,
} from './interaction-operations.ts';

const uninstallUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not uninstall an app from a session.',
);
const pullAppGroupUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not expose iOS App Group containers.',
);
const mediaUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'media add is not available on Revyl devices.',
);
const appStateUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not report which app the device has in the foreground.',
);
/**
 * The worker's `device_logs` action streams the platform's own log output, which is not the app's
 * os_log or logcat stream the app-log owner reads and reattaches to.
 */
const appLogUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not expose an app log stream.',
);
/** `install_status` reports one install the worker performed, not the device's installed apps. */
const appInventoryUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not report the apps installed on a session.',
);
const networkUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not expose a network capture for a session.',
);
const recordingUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl streams the screen for its own viewer and does not expose a recording.',
);
const customSnapshotUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Custom snapshot actions are available only on a local iOS runner.',
);
const viewportUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl rents a device at the size its model has.',
);
/**
 * A point read needs a local tool — adb, the XCUITest runner — and the worker has no such action.
 * Provider ownership never borrows the local family's read, so a text wait polls the captured tree.
 */
const elementTextUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl-owned devices read element text from the captured tree only.',
);
const headlessUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Headless boot is unavailable for provider-owned devices.',
);
const prepareUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Apple runner preparation is unavailable for Revyl-owned devices.',
);
/** Revyl rents the device to one session, so there is no target to start or stop by hand. */
const shutdownUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl owns the target lifecycle for provider-owned devices.',
);
const runtimeHintsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Runtime hints are not applied to provider-owned devices.',
);
const portReverseUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not expose port reverse; publish the app server at a public URL instead.',
);
const microphoneUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not support microphone injection. Select a local iOS Simulator on macOS.',
);
const audioProbeUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not expose the audio probe.',
);
/**
 * `perf` samples frame, memory and profiler counters from the host tools around a local device —
 * xctrace, dumpsys, the app's own instrumentation. The worker answers none of them, and the captured
 * tree the text reads fall back to says nothing about them either.
 */
const perfUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not expose frame, memory, or profiler counters for a session.',
);
/** Only the app the session started with can be named, so an unnamed open target cannot be resolved. */
const openTargetUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl open requires the app the session was started with.',
);
/**
 * The worker starts the app the way the platform does, with no process arguments, so a live open
 * serves launches but refuses the ones that carry arguments: the subject lets a preflight reader
 * meet that refusal before it dispatches the launch's first mutation (#5733).
 */
const launchArgumentsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl launches an app without arguments; open a deep link instead.',
);
const openApplicationLive: RuntimeOperationFact = Object.freeze({
  available: true,
  subjects: Object.freeze({ [OPEN_LAUNCH_ARGUMENTS_SUBJECT]: launchArgumentsUnavailable }),
});
const closeTargetUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl close requires the app the session was started with.',
);

/**
 * The lifecycle cells, which the owner also reports for the not-live-session fallback. Revyl's
 * launch and kill actions answer for the app the session started with, so opening and closing share
 * one verdict; the runner, hint, and port-reverse legs belong to a local host and never to a
 * rented device.
 */
export function revylLifecycleFacts(device: DeviceInfo, live: boolean) {
  return lifecycleFacts(isSupportedRevylRuntimeDevice(device), live);
}

function lifecycleFacts(supported: boolean, live: boolean) {
  const target = supported ? (live ? available : liveSessionUnavailable) : openTargetUnavailable;
  const openApplication = supported
    ? live
      ? openApplicationLive
      : liveSessionUnavailable
    : openTargetUnavailable;
  const closeTarget = supported
    ? live
      ? available
      : liveSessionUnavailable
    : closeTargetUnavailable;
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: target,
    prepareApplicationOpen: target,
    openApplication,
    applyRuntimeHints: runtimeHintsUnavailable,
    clearRuntimeHints: runtimeHintsUnavailable,
    closeApplication: closeTarget,
    finalizeApplicationClose: closeTarget,
    prepareAppleRunner: prepareUnavailable,
    configureProviderPortReverse: portReverseUnavailable,
  });
}

/** The facts of a live Revyl session: what its device-proxy actions carry, and what they do not. */
export function revylFacts(device: DeviceInfo): RuntimeFacts<PlatformRuntimeOperations> {
  return Object.freeze({
    device: { ...deviceShape(device), providerMode: 'provider-runtime' },
    operations: revylOperationFacts(device, revylLifecycleFacts(device, true)),
  });
}

export function revylProfileFacts(platform: 'ios' | 'android') {
  return revylOperationFacts(
    { platform: platform === 'ios' ? 'apple' : 'android' },
    lifecycleFacts(true, true),
  );
}

function revylOperationFacts(
  device: Pick<DeviceInfo, 'platform'>,
  lifecycle: ReturnType<typeof revylLifecycleFacts>,
): RuntimeFacts<PlatformRuntimeOperations>['operations'] {
  return {
    accessibilityAudit: unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason),
    appLogInspect: appLogUnavailable,
    appLogDoctor: appLogUnavailable,
    appLogStart: appLogUnavailable,
    appLogReattach: appLogUnavailable,
    appLogCleanup: appLogUnavailable,
    listApps: appInventoryUnavailable,
    // The build goes to the session's storage and the worker installs it from there.
    deployApp: available,
    materializeAppSource: available,
    deployMaterializedApp: available,
    sendPushNotification: REVYL_PUSH_UNAVAILABLE,
    pullAppGroupFile: pullAppGroupUnavailable,
    addMedia: mediaUnavailable,
    uninstallApp: uninstallUnavailable,
    appState: appStateUnavailable,
    networkDump: networkUnavailable,
    screenRecordingStart: recordingUnavailable,
    screenRecordingReattach: recordingUnavailable,
    screenRecordingCleanup: recordingUnavailable,
    ...snapshotRuntimeOperationFacts({
      capture: available,
      customActions: customSnapshotUnavailable,
      withoutActiveApp: available,
    }),
    ...screenshotRuntimeOperationFacts({ capture: available }),
    // A live selector read needs the local reader's rescue hook, which a rented device has none of,
    // so both text readings answer from the captured tree like `elementText` does.
    ...selectorObservationRuntimeOperationFacts({
      findText: elementTextUnavailable,
      querySelector: elementTextUnavailable,
    }),
    ...viewportRuntimeOperationFacts({ setViewport: viewportUnavailable }),
    ...revylInteractionOperationFacts(),
    ...elementTextRuntimeOperationFacts({ readTextAtPoint: elementTextUnavailable }),
    ...revylNavigationOperationFacts(device),
    ...revylUnsupportedOperationFacts(),
    ...revylSettingsOperationFacts(device),
    ...audioProbeRuntimeOperationFacts({
      microphone: microphoneUnavailable,
      capture: audioProbeUnavailable,
      query: audioProbeUnavailable,
    }),
    ...perfRuntimeOperationFacts({
      frames: perfUnavailable,
      memorySample: perfUnavailable,
      memorySnapshot: perfUnavailable,
      nativeCapture: perfUnavailable,
      profileReport: perfUnavailable,
    }),
    ensureReady: available,
    bootTarget: available,
    bootTargetHeadless: headlessUnavailable,
    shutdownTarget: shutdownUnavailable,
    ...lifecycle,
  };
}

/**
 * The cells the not-live fallback reports, one per family. Revyl keeps nothing that reaches the
 * device when its session is gone, so the owner builds that whole facts value through the shared
 * unavailable-facts helper rather than overriding the live facts cell by cell.
 */
export const revylUnavailableCells = Object.freeze({
  appLog: liveSessionUnavailable,
  appState: liveSessionUnavailable,
  appDeployment: liveSessionUnavailable,
  apps: liveSessionUnavailable,
  network: liveSessionUnavailable,
  screenRecording: liveSessionUnavailable,
  screenshot: liveSessionUnavailable,
  snapshot: liveSessionUnavailable,
  viewport: liveSessionUnavailable,
  focus: liveSessionUnavailable,
  gesture: liveSessionUnavailable,
  scroll: liveSessionUnavailable,
  typeText: liveSessionUnavailable,
  touch: liveSessionUnavailable,
  elementText: liveSessionUnavailable,
  back: liveSessionUnavailable,
  orientation: liveSessionUnavailable,
  fold: REVYL_FOLD_UNAVAILABLE,
  telephony: REVYL_TELEPHONY_UNAVAILABLE,
  tvRemote: liveSessionUnavailable,
  keyboard: liveSessionUnavailable,
  voiceOver: liveSessionUnavailable,
  clipboard: liveSessionUnavailable,
  systemButton: liveSessionUnavailable,
  triggerAppEvent: liveSessionUnavailable,
  settings: liveSessionUnavailable,
  readAlert: liveSessionUnavailable,
  awaitAlert: liveSessionUnavailable,
  acceptAlert: liveSessionUnavailable,
  dismissAlert: liveSessionUnavailable,
  microphone: liveSessionUnavailable,
  audioProbeCapture: liveSessionUnavailable,
  audioProbeQuery: liveSessionUnavailable,
  perf: liveSessionUnavailable,
  readiness: liveSessionUnavailable,
  shutdown: liveSessionUnavailable,
});
