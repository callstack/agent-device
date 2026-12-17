/**
 * Named Android mechanics surface for root/runtime consumers.
 *
 * The package root remains the metadata and lazy-runtime façade. This facet is the explicit
 * implementation seam for selected Android use; host-bound adb wiring is supplied separately by
 * the root composition module.
 */
import type { LockScreenState } from '@agent-device/contracts/device';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { OwnerIdentity } from '@agent-device/host-kit/process';

export async function loadAndroidMetro() {
  return await import('./metro-forward.ts');
}

export async function cleanupApksimForOwner(
  host: HostEnvironment,
  owner: OwnerIdentity,
): Promise<void> {
  const { cleanupApksimForOwner: cleanup } = await import('./apksim/owner.ts');
  await cleanup(host, owner);
}

export {
  androidAdbHostTarget,
  androidAdbInvocation,
  androidAdbSerialTarget,
  lowerAndroidAdbInvocation,
  parseAndroidAdbArgv,
  requireManagedAndroidAdbCommand,
  requireManagedAndroidAdbSerial,
  serializeAndroidAdbInvocation,
  type AndroidAdbInvocation,
} from './adb-transport.ts';
export {
  androidAdbResultError,
  attachAdbFailureHint,
  classifyAdbFailure,
  type AndroidAdbFailureClassification,
  createAndroidPortReverseManager,
  createDeviceAdbExecutor,
  createLocalAndroidAdbProvider,
  installAndroidAdbPackage,
  pullAndroidAdbFile,
  resolveAndroidAdbExecutor,
  resolveAndroidAdbProvider,
  resolveAndroidTextInjector,
  resolveAndroidTouchProvider,
  resolveScopedAndroidAdbBackgroundTransport,
  resolveScopedAndroidAdbExecutor,
  runAdbExecOut,
  runAdbShell,
  runAndroidHostAdb,
  withAndroidAdbProvider,
  withAndroidHostAdbTransport,
  type AndroidAdbExecutor,
  type AndroidAdbExecutorOptions,
  type AndroidAdbExecutorResult,
  type AndroidAdbProcess,
  type AndroidAdbProvider,
  type AndroidPortReverseEndpoint,
  type AndroidTextInputAction,
  type AndroidTextInjectionRequest,
  type AndroidTouchInjector,
} from './adb-executor.ts';
export {
  androidAdbForwardsDeviceExitStatus,
  resetAndroidAdbShellProtocolProbes,
} from './adb-shell-protocol.ts';
export { runAndroidAdb, runAndroidExecOut, runAndroidShell, sleep } from './adb.ts';
export { handleAndroidAlert, type AndroidAlertResult } from './alert.ts';
export {
  classifyAndroidAlertIdentifier,
  findAndroidAlertCandidate,
  isAndroidPermissionPackage,
  type AndroidAlertButton,
  type AndroidAlertCandidate,
  type AndroidAlertInfo,
} from './alert-detection.ts';
export {
  forceStopAndroidAppWithAdb,
  openAndroidAppWithAdb,
  type AndroidOpenAppWithAdbOptions,
} from './app-control.ts';
export {
  androidAppsDiscoveryHint,
  inferAndroidAppName,
  resolveAndroidApp,
  withAndroidAppResolutionCacheInvalidated,
  type AndroidAppResolution,
} from './app-deployment-resolution.ts';
export { installAndroidInstallablePath } from './app-deployment.ts';
export type {
  AndroidAppListFilter,
  AndroidAppListOptions,
  AndroidAppListTarget,
} from './app-helpers.ts';
export async function listAndroidAppsWithAdb(
  ...args: Parameters<typeof import('./app-helpers.ts').listAndroidAppsWithAdb>
): Promise<Awaited<ReturnType<typeof import('./app-helpers.ts').listAndroidAppsWithAdb>>> {
  const { listAndroidAppsWithAdb: load } = await import('./app-helpers.ts');
  return await load(...args);
}
export {
  closeAndroidApp,
  isAmStartError,
  openAndroidApp,
  openAndroidDevice,
  parseAndroidLaunchComponent,
  type OpenAndroidAppOptions,
} from './app-lifecycle.ts';
export {
  ANDROID_FOCUSED_WINDOW_MARKER,
  ANDROID_FOCUS_MARKERS,
  parseAndroidLaunchablePackages,
  parseAndroidUserInstalledPackages,
  readAndroidBlockingDialogFocus,
  type AndroidBlockingDialogFocus,
  type AndroidBlockingDialogRead,
} from './app-parsers.ts';
export async function loadAndroidClipboardSupport() {
  return await import('./clipboard-shell-response.ts');
}
export {
  dismissAndroidKeyboard,
  dismissAndroidKeyboardWithAdb,
  getAndroidKeyboardState,
  getAndroidKeyboardStatusWithAdb,
  probeAndroidClipboardRead,
  readAndroidClipboardText,
  readAndroidClipboardWithAdb,
  writeAndroidClipboardText,
  writeAndroidClipboardWithAdb,
  type AndroidKeyboardDismissResult,
  type AndroidKeyboardState,
} from './device-input-state.ts';
export { androidDeviceChecks, androidToolchainCheck } from './doctor.ts';
export { waitForAndroidBoot } from './emulator-lifecycle.ts';
export {
  androidFillFailureDetails,
  androidFillFailureMessage,
  buildAndroidFillUnconfirmedVerification,
  completeAndroidFillVerification,
  readAndroidFillTargetBeforeMutation,
  readAndroidTextAtPoint,
  readAndroidTextAtPointInHierarchy,
  verifyAndroidFilledText,
  verifyAndroidFilledTextInHierarchy,
  type AndroidFillVerification,
} from './fill-verification.ts';
export { validateAndroidGestureViewport } from './gesture-viewport.ts';
export {
  inspectInstalledAndroidHelper,
  makeEnsureAndroidHelperInstalled,
  resolveAndroidHelperArtifact,
  verifyAndroidHelperApkChecksum,
  type AndroidHelperInstallDecision,
  type InstalledAndroidHelperState,
} from './helper-package-install.ts';
export { activateAndroidTestIme } from './ime-activation.ts';
export {
  ANDROID_IME_HELPER_SERVICE_COMPONENT,
  clearAndroidImeHelperText,
  ensureAndroidImeHelper,
  getAndroidImeHelperDeviceKey,
  isAndroidImeHelperPackage,
  resetAndroidImeHelperInstallCache,
  resolveAndroidImeHelperArtifact,
  selectAndroidImeHelperArtifact,
  sendAndroidImeHelperText,
} from './ime-helper.ts';
export {
  ANDROID_TEST_IME_SETTINGS_KEYS,
  listAndroidAdbSerialsQuick,
  observeAndroidAdbDevices,
  readAndroidDefaultInputMethod,
  restoreAndroidTestIme,
  restoreOrphanedAndroidTestImeOnDaemonStartup,
  isAndroidTestImeActive,
  resetAndroidTestImeActivationCacheForTests,
  setAndroidTestImeActiveForTests,
} from './ime-lifecycle.ts';
export {
  clearAndroidTestImeFlushRecord,
  clearAndroidTestImeRecoveryMarker,
  readAndroidTestImeFlushRecord,
  readAndroidTestImeRecoveryMarkers,
  writeAndroidTestImeFlushRecord,
  writeAndroidTestImeRecoveryMarker,
} from './ime-recovery-marker.ts';
export {
  appSwitcherAndroid,
  backAndroid,
  doubleTapAndroid,
  focusAndroid,
  getAndroidScreenSize,
  homeAndroid,
  longPressAndroid,
  pressAndroid,
  pressAndroidEnter,
  pressAndroidHardwareButton,
  pressAndroidTvRemote,
  scrollAndroid,
  setAndroidOrientation,
  unlockAndroidOrientation,
} from './input-actions.ts';
export {
  prepareAndroidInstallArtifact,
  type PreparedAndroidInstallArtifact,
} from './install-artifact.ts';
export {
  parseInstrumentationRecords,
  readAndroidHelperManifestInteger,
  readAndroidHelperManifestLiteral,
  readInstrumentationResultBoolean,
  readInstrumentationResultNumber,
} from './instrumentation-helper.ts';
export type { AndroidLogcatCaptureOptions } from './logcat.ts';
export async function captureAndroidLogcatWithAdb(
  ...args: Parameters<typeof import('./logcat.ts').captureAndroidLogcatWithAdb>
): Promise<Awaited<ReturnType<typeof import('./logcat.ts').captureAndroidLogcatWithAdb>>> {
  const { captureAndroidLogcatWithAdb: load } = await import('./logcat.ts');
  return await load(...args);
}
export { resolveAndroidArchivePackageName } from './manifest.ts';
export { pushAndroidNotification } from './notifications.ts';
export {
  classifyAndroidAppTarget,
  formatAndroidInstalledPackageRequiredMessage,
  type AndroidAppTargetKind,
} from './open-target.ts';
export async function resolveAndroidPackageForOpen(
  ...args: Parameters<typeof import('./open-target-resolution.ts').resolveAndroidPackageForOpen>
): Promise<
  Awaited<ReturnType<typeof import('./open-target-resolution.ts').resolveAndroidPackageForOpen>>
> {
  const { resolveAndroidPackageForOpen: load } = await import('./open-target-resolution.ts');
  return await load(...args);
}
export async function inferAndroidPackageAfterOpen(
  ...args: Parameters<typeof import('./open-target-resolution.ts').inferAndroidPackageAfterOpen>
): Promise<
  Awaited<ReturnType<typeof import('./open-target-resolution.ts').inferAndroidPackageAfterOpen>>
> {
  const { inferAndroidPackageAfterOpen: load } = await import('./open-target-resolution.ts');
  return await load(...args);
}
export {
  resetAndroidFramePerfStats,
  sampleAndroidFramePerf,
  type AndroidFramePerfOptions,
  type AndroidFramePerfSample,
} from './perf-frame.ts';
export type {
  AndroidNativePerfOptions,
  AndroidNativePerfStartResult,
  AndroidNativePerfStopResult,
} from './perf-native-types.ts';
export {
  cleanupAndroidNativePerfSession,
  startAndroidPerfettoTrace,
  startAndroidSimpleperfProfile,
  stopAndroidPerfettoTrace,
  stopAndroidSimpleperfProfile,
  writeAndroidSimpleperfReport,
  type AndroidNativePerfSession,
} from './perf-native.ts';
export {
  captureAndroidHeapSnapshot,
  sampleAndroidMemoryPerf,
  type AndroidHeapSnapshotResult,
  type AndroidMemoryConsumer,
  type AndroidMemoryPerfSample,
  type AndroidPerfOptions,
} from './perf.ts';
export {
  annotateAndroidNativePerfError,
  buildAndroidNativeToolUnavailableHint,
} from './perf-native-errors.ts';
export { androidRevokedPermissionWarning, setAndroidPermission } from './settings-permission.ts';
export { readAndroidSetting, setAndroidSetting, type AndroidSetting } from './settings.ts';
export {
  androidCaptureFailureReasonDetail,
  androidCaptureFailureReasonFromExitCode,
  androidCaptureFailureReasonFromHelperResult,
} from './snapshot-capture-failure-reason.ts';
export {
  androidSnapshotPublicationInput,
  createAndroidSnapshotCapture,
  requireCompleteAndroidSnapshotCapture,
  type AndroidSnapshotCapture,
  type AndroidSnapshotPublicationInput,
} from './snapshot-capture.ts';
export { buildAndroidSnapshotClickabilityEvidence } from './snapshot-clickability.ts';
export {
  classifyAndroidHelperContent,
  type AndroidHelperContentRecoveryDecision,
} from './snapshot-content-recovery.ts';
export { parseAndroidSnapshotHelperManifest } from './snapshot-helper-artifact.ts';
export {
  buildAndroidSnapshotHelperArgs,
  buildAndroidSnapshotHelperCaptureOptions,
  captureAndroidSnapshotWithHelper,
  parseAndroidSnapshotHelperOutput,
  resolveAndroidSnapshotHelperCaptureOptions,
  type AndroidSnapshotHelperResolvedCaptureOptions,
} from './snapshot-helper-capture.ts';
export {
  ensureAndroidSnapshotHelper,
  forgetAndroidSnapshotHelperInstall,
  parseAndroidSnapshotHelperManifest as parseAndroidHelperManifest,
  resetAndroidSnapshotHelperSessions,
  stopAndroidSnapshotHelperSession,
  stopAndroidSnapshotHelperSessionForDevice,
  captureAndroidSnapshotWithHelperSession,
  type AndroidSnapshotHelperArtifact,
  type AndroidSnapshotHelperInstallPolicy,
  type AndroidSnapshotHelperInstallResult,
  type AndroidSnapshotHelperOutput,
} from './snapshot-helper.ts';
export { resetAndroidSnapshotHelperInstallCache } from './snapshot-helper-install.ts';
export { runAndroidSnapshotHelperSessionTouchCommand } from './snapshot-helper-session.ts';
export {
  resetAndroidSnapshotHelperRuntime,
  retireAndroidSnapshotHelperAfterContentFailure,
} from './snapshot-helper-runtime.ts';
export {
  ANDROID_SNAPSHOT_HELPER_CAPTURE_PHASE,
  ANDROID_SNAPSHOT_HELPER_SESSION_CAPTURE_PHASE,
  snapshotAndroid,
  type AndroidSnapshotOptions,
} from './snapshot.ts';
export { screenshotAndroid, type AndroidScreenshotOptions } from './screenshot.ts';
export {
  ANDROID_SNAPSHOT_PRESENTATION_DEFAULT_DEADLINE_MS,
  AndroidSnapshotPresentationFailure,
  createAndroidSnapshotPresentationBudget,
  createAndroidSnapshotPresentationNode,
  isAndroidSnapshotPresentationFailure,
  validateAndroidRegularPresentation,
  type AndroidSnapshotPresentationAnalysis,
  type AndroidSnapshotPresentationBudget,
  type AndroidSnapshotPresentationFailureDetails,
  type AndroidSnapshotPresentationFailurePhase,
  type AndroidSnapshotPresentationNode,
  type AndroidSnapshotPresentationOptions,
} from './snapshot-presentation.ts';
export type {
  AndroidHelperSessionScope,
  AndroidSnapshotHelperCaptureOptions,
  AndroidSnapshotHelperManifest,
  AndroidSnapshotHelperMetadata,
  AndroidSnapshotHelperTransport,
} from './snapshot-helper-types.ts';
export type { AndroidImeHelperArtifact, AndroidImeHelperManifest } from './helper-artifacts.ts';
export type { AndroidAdbEnvironment, AndroidAdbFileHost, AndroidAdbHost } from './adb-host.ts';
export { ensureAndroidSdkPathConfigured } from './sdk.ts';
export { fillAndroid, typeAndroid } from './text-input.ts';
export {
  executeAndroidTouchPlan,
  readAndroidDisplayDensity,
  readAndroidGestureViewport,
} from './touch-executor.ts';
export {
  ANDROID_TOUCH_HELPER_GESTURE_PHASE,
  ANDROID_TOUCH_PLAN_PROTOCOL,
  executeAndroidTouchHelperPlan,
  normalizeAndroidTouchHelperGestureRequest,
  readAndroidTouchHelperFinalRecord,
  readAndroidTouchHelperViewportReading,
} from './touch-helper.ts';
export {
  lowerAndroidTouchPlan,
  type AndroidLongPressTouchPlan,
  type AndroidLoweredTouchPlan,
  type AndroidTouchPlan,
} from './touch-plan-lowering.ts';
export {
  androidUiNodes,
  buildUiHierarchySnapshot,
  parseUiHierarchyTree,
  type AndroidBuiltSnapshot,
  type AndroidSnapshotAnalysis,
  type AndroidUiHierarchy,
  type AndroidUiHierarchySnapshotOptions,
  type AndroidUiNodeMetadata,
} from './ui-hierarchy.ts';
export {
  createAndroidWindowDumpReader,
  getAndroidAppState,
  getAndroidBlockingDialogObservation,
  resetAndroidWindowDumpFocusMemoForTests,
  type AndroidBlockingDialogObservation,
  type AndroidWindowDumpReader,
} from './window-state.ts';

export async function createAndroidAppDeploymentOperations(
  params: Parameters<
    typeof import('./deployment/runtime.ts').createAndroidAppDeploymentOperations
  >[0],
) {
  const { createAndroidAppDeploymentOperations: bind } = await import('./deployment/runtime.ts');
  return bind(params);
}

export async function bindAndroidScreenRecordingRuntime(
  params: Parameters<typeof import('./recording/runtime.ts').bindAndroidScreenRecordingRuntime>[0],
) {
  const { bindAndroidScreenRecordingRuntime: bind } = await import('./recording/runtime.ts');
  return await bind(params);
}

export async function createLeaseAndroidAppLogRuntime(
  ...params: Parameters<typeof import('./logs/runtime.ts').createLeaseAndroidAppLogRuntime>
) {
  const { createLeaseAndroidAppLogRuntime: create } = await import('./logs/runtime.ts');
  return create(...params);
}

export async function createAndroidPerfOperations(
  params: Parameters<typeof import('./perf/runtime.ts').createAndroidPerfOperations>[0],
) {
  const { createAndroidPerfOperations: bind } = await import('./perf/runtime.ts');
  return bind(params);
}

/** Deferred to keep this entry's eager closure within scripts/__tests__/eager-closure-budgets.test.ts. */
export async function shakeAndroidEmulator(
  device: DeviceInfo,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { shakeAndroidEmulator: shake } = await import('./shake/console-shake.ts');
  await shake(device, signal);
}

/** Deferred to keep this entry's eager closure within scripts/__tests__/eager-closure-budgets.test.ts. */
export async function lockAndroidScreen(
  device: DeviceInfo,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { lockAndroidScreen: lock } = await import('./lock-screen.ts');
  await lock(device, signal);
}

/** Deferred like {@link lockAndroidScreen}. */
export async function readAndroidLockScreenState(
  device: DeviceInfo,
  signal: AbortSignal | undefined,
): Promise<LockScreenState> {
  const { readAndroidLockScreenState: read } = await import('./lock-screen.ts');
  return await read(device, signal);
}

/** Deferred like {@link lockAndroidScreen}. */
export async function unlockAndroidScreen(
  device: DeviceInfo,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { unlockAndroidScreen: unlock } = await import('./lock-screen.ts');
  await unlock(device, signal);
}
