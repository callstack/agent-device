import type { OpenApplicationRunnerDemand } from '@agent-device/contracts/application-lifecycle-runtime';
import type { RuntimeOperationName } from '@agent-device/contracts/runtime-operation-names';

/**
 * Which host the Apple runtime executes each declared runtime operation through on a local iOS
 * Simulator. `runner` operations need the XCTest runner; `simulator` operations are served by
 * simctl, the host AX bridge, or host-side tooling and never wait for runner readiness.
 *
 * Bridge-eligible snapshots keep their typed XCTest fallback, but a fallback is a recovery, not a
 * plan requirement, so they classify as `simulator`. The record is complete over the runtime
 * operation vocabulary by construction: a new operation refuses to compile until it is classified.
 */
type AppleSimulatorOperationHost = 'runner' | 'simulator';

const APPLE_SIMULATOR_OPERATION_HOSTS: Readonly<
  Record<RuntimeOperationName, AppleSimulatorOperationHost>
> = Object.freeze({
  // Application lifecycle: simctl launch/terminate and host readiness.
  resolveOpenTarget: 'simulator',
  prepareApplicationOpen: 'simulator',
  openApplication: 'simulator',
  applyRuntimeHints: 'simulator',
  clearRuntimeHints: 'simulator',
  closeApplication: 'simulator',
  finalizeApplicationClose: 'simulator',
  prepareAppleRunner: 'runner',
  accessibilityAudit: 'runner',
  configureProviderPortReverse: 'simulator',
  ensureReady: 'simulator',
  bootTarget: 'simulator',
  bootTargetHeadless: 'simulator',
  shutdownTarget: 'simulator',
  // App inventory, deployment, state, logs, network, audio: simctl and host tooling.
  listApps: 'simulator',
  deployApp: 'simulator',
  materializeAppSource: 'simulator',
  deployMaterializedApp: 'simulator',
  sendPushNotification: 'simulator',
  pullAppGroupFile: 'simulator',
  addMedia: 'simulator',
  uninstallApp: 'simulator',
  appState: 'simulator',
  appLogStart: 'simulator',
  appLogInspect: 'simulator',
  appLogDoctor: 'simulator',
  appLogReattach: 'simulator',
  appLogCleanup: 'simulator',
  networkDump: 'simulator',
  pullDebugCrashes: 'simulator',
  audioProbeStart: 'simulator',
  audioProbeQuery: 'simulator',
  audioProbeReattach: 'simulator',
  audioProbeCleanup: 'simulator',
  readClipboard: 'simulator',
  // The runner writes the pasteboard: `simctl pbcopy` leaves it empty under Xcode 27.
  writeClipboard: 'runner',
  setSetting: 'simulator',
  readSetting: 'simulator',
  setFoldPose: 'simulator',
  shake: 'simulator',
  // `simctl spawn notifyutil -g` reads SpringBoard's lock state; lock and unlock need the runner.
  lockScreenStatus: 'simulator',
  // Refused on every Apple leaf at admission, so nothing waits on the runner. The volume keys are
  // refused on the simulator leaf too (XCUIDevice exposes no volume press there), and power and
  // the mute/sleep/wake/media keys are refused on every kind and OS.
  sendTelephonyEvent: 'simulator',
  unlockOrientation: 'simulator',
  power: 'simulator',
  volumeDown: 'simulator',
  volumeUp: 'simulator',
  mute: 'simulator',
  sleep: 'simulator',
  wake: 'simulator',
  mediaPlayPause: 'simulator',
  mediaNext: 'simulator',
  mediaPrevious: 'simulator',
  mediaRewind: 'simulator',
  mediaFastForward: 'simulator',
  // Observation: the AX bridge presents regular and raw trees; custom actions need XCTest.
  captureSnapshot: 'simulator',
  captureSnapshotWithoutActiveApp: 'simulator',
  captureSnapshotWithCustomActions: 'runner',
  captureScreenshot: 'simulator',
  findText: 'runner',
  querySelector: 'runner',
  readTextAtPoint: 'runner',
  // Every interaction and runner-driven capture.
  tapPoint: 'runner',
  tapRef: 'runner',
  tapElementSelector: 'runner',
  fillPoint: 'runner',
  fillRef: 'runner',
  longPressPoint: 'runner',
  hoverPoint: 'runner',
  hoverRef: 'runner',
  focusPoint: 'runner',
  typeText: 'runner',
  scrollDirection: 'runner',
  performGesturePlan: 'runner',
  performMultiTouchGesturePlan: 'runner',
  performTargetAuthoredDrag: 'runner',
  performDirectionalFlingPlan: 'runner',
  gestureViewport: 'runner',
  // Apple declares no density read: snapshots are already in points.
  readDisplayDensity: 'simulator',
  setViewport: 'runner',
  back: 'runner',
  home: 'runner',
  setOrientation: 'runner',
  appSwitcher: 'runner',
  actionButton: 'runner',
  lockScreen: 'runner',
  unlockScreen: 'runner',
  tvRemote: 'runner',
  keyboardDismiss: 'runner',
  keyboardEnter: 'runner',
  keyboardPress: 'runner',
  keyboardStatus: 'runner',
  voiceOver: 'runner',
  triggerAppEvent: 'runner',
  readAlert: 'runner',
  awaitAlert: 'runner',
  acceptAlert: 'runner',
  dismissAlert: 'runner',
  perfFrames: 'runner',
  perfMemorySample: 'runner',
  perfMemorySnapshot: 'runner',
  perfNativeCaptureStart: 'runner',
  perfNativeCaptureReattach: 'runner',
  perfNativeCaptureCleanup: 'runner',
  perfProfileReport: 'runner',
  screenRecordingStart: 'runner',
  screenRecordingReattach: 'runner',
  screenRecordingCleanup: 'runner',
});

/** The host that serves `operation` on a local iOS Simulator. */
export function appleSimulatorOperationHost(
  operation: RuntimeOperationName,
): AppleSimulatorOperationHost {
  return APPLE_SIMULATOR_OPERATION_HOSTS[operation];
}

/**
 * The runner demand of one local-Simulator open. An unknown plan keeps today's speculative
 * prewarm; a plan whose required operations are all simulator-served proves no runner is needed;
 * any runner-served operation makes readiness worth preparing now.
 */
export function resolveAppleSimulatorRunnerDemand(
  operations: readonly RuntimeOperationName[] | undefined,
): OpenApplicationRunnerDemand {
  if (operations === undefined) return 'possible';
  return operations.some((operation) => APPLE_SIMULATOR_OPERATION_HOSTS[operation] === 'runner')
    ? 'required'
    : 'none';
}
