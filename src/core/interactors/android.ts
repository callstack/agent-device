import '../../platform-runtime-android-adb-host.ts';
import {
  appSwitcherAndroid,
  androidSnapshotPublicationInput,
  backAndroid,
  closeAndroidApp,
  dismissAndroidKeyboard,
  executeAndroidTouchPlan,
  fillAndroid,
  focusAndroid,
  getAndroidKeyboardState,
  handleAndroidAlert,
  homeAndroid,
  longPressAndroid,
  openAndroidApp,
  openAndroidDevice,
  doubleTapAndroid,
  pressAndroid,
  pressAndroidEnter,
  pressAndroidHardwareButton,
  pressAndroidTvRemote,
  readAndroidClipboardText,
  readAndroidDisplayDensity,
  readAndroidGestureViewport,
  scrollAndroid,
  screenshotAndroid,
  setAndroidOrientation,
  unlockAndroidOrientation,
  readAndroidSetting,
  setAndroidSetting,
  shakeAndroidEmulator,
  lockAndroidScreen,
  unlockAndroidScreen,
  readAndroidLockScreenState,
  snapshotAndroid,
  typeAndroid,
  withAndroidAdbProvider,
  writeAndroidClipboardText,
  type AndroidAdbProvider,
  type AndroidHelperSessionScope,
} from '@agent-device/platform-android/mechanics';
import { withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import { withMethodScope } from '@agent-device/kernel/scoped-provider';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type {
  AlertInteractorOptions,
  Interactor,
  RunnerContext,
} from '@agent-device/contracts/interactor-types';
import {
  ALERT_LABEL_UNSUPPORTED_DETAILS,
  ALERT_LABEL_UNSUPPORTED_MESSAGE,
} from '@agent-device/contracts/alert-contract';
import { AppError } from '@agent-device/kernel/errors';
import { buildSnapshotState } from '@agent-device/capture-kit/snapshot-state';

/**
 * `appBundleId` is present exactly for app-backed daemon sessions, whose teardown releases the
 * helper. Standalone device work has no such owner, so it releases the helper per command and
 * leaves nothing squatting UiAutomation.
 */
function androidHelperSessionScope(appBundleId: string | undefined): AndroidHelperSessionScope {
  return appBundleId ? 'daemon-session' : 'command';
}

/** Android picks alert buttons by label preference only, so `--label` refuses before anything is pressed. */
function refuseAlertLabel(options: AlertInteractorOptions | undefined): void {
  if (options?.label === undefined) return;
  throw new AppError('UNSUPPORTED_OPERATION', ALERT_LABEL_UNSUPPORTED_MESSAGE, {
    ...ALERT_LABEL_UNSUPPORTED_DETAILS,
  });
}

export function createAndroidInteractor(
  device: DeviceInfo,
  provider?: AndroidAdbProvider,
  runnerContext?: Pick<RunnerContext, 'signal' | 'requestDeadlineAtMs' | 'appBundleId'>,
): Interactor {
  const helperSessionScope = androidHelperSessionScope(runnerContext?.appBundleId);
  const alertOptions = (timeoutMs?: number) => ({
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(runnerContext?.signal ? { signal: runnerContext.signal } : {}),
    captureNodes: async (seam: { signal: AbortSignal }) => {
      const capture = await snapshotAndroid(device, {
        includeHiddenContentHints: false,
        signal: seam.signal,
        // App-backed sessions keep the snapshot helper warm; a command-scoped probe would
        // force-stop and cold-restart it inside the window that bounds the probe.
        helperSessionScope,
      });
      return buildSnapshotState(androidSnapshotPublicationInput(capture), undefined).nodes;
    },
  });
  const interactor: Interactor = {
    open: async (app, options) => ({
      launchedAppBundleId: await openAndroidApp(device, app, {
        signal: runnerContext?.signal,
        requestDeadlineAtMs: runnerContext?.requestDeadlineAtMs,
        metroRoutePort: options?.metroRoutePort,
        activity: options?.activity,
        appBundleId: options?.appBundleId,
        launchArgs: options?.launchArgs,
        terminateRunningApp: options?.terminateRunningApp,
        url: options?.url,
      }),
    }),
    openDevice: () => openAndroidDevice(device),
    close: (app) => closeAndroidApp(device, app),
    tap: (x, y) => pressAndroid(device, x, y),
    doubleTap: (x, y) => doubleTapAndroid(device, x, y, runnerContext?.signal),
    longPress: (x, y, durationMs) =>
      longPressAndroid(device, x, y, durationMs, runnerContext?.signal),
    focus: (x, y) => focusAndroid(device, x, y),
    type: (text, delayMs) => typeAndroid(device, text, delayMs),
    fill: (x, y, text, delayMs, options) =>
      fillAndroid(device, x, y, text, delayMs, { helperSessionScope }, options?.target),
    scroll: (direction, options) =>
      scrollAndroid(device, direction, { ...options, helperSessionScope }),
    performGesture: (plan) => executeAndroidTouchPlan(device, plan, runnerContext?.signal),
    gestureViewport: () => readAndroidGestureViewport(device, { helperSessionScope }),
    readDisplayDensity: (options) =>
      readAndroidDisplayDensity(device, options?.signal ?? runnerContext?.signal),
    screenshot: (outPath, options) => screenshotAndroid(device, outPath, options),
    readTextAtPoint: async (point, options) => {
      const { readAndroidTextAtPoint } = await import('@agent-device/platform-android/mechanics');
      const read = await readAndroidTextAtPoint(device, point.x, point.y, {
        helperSessionScope: androidHelperSessionScope(options?.appBundleId),
        target: options?.target,
      });
      return read ?? undefined;
    },
    snapshot: async (options) => {
      const snapshotOptions = options ?? {};
      const result = await withDiagnosticTimer(
        'snapshot_capture',
        async () =>
          await snapshotAndroid(device, {
            appBundleId: snapshotOptions.appBundleId,
            signal: snapshotOptions.signal ?? runnerContext?.signal,
            interactiveOnly: snapshotOptions.interactiveOnly,
            depth: snapshotOptions.depth,
            scope: snapshotOptions.scope,
            raw: snapshotOptions.raw,
            includeHiddenContentHints: snapshotOptions.includeHiddenContentHints,
            helperSessionScope: androidHelperSessionScope(snapshotOptions.appBundleId),
            transient: snapshotOptions.transient,
            idleWait:
              snapshotOptions.captureBasis === 'unchanged-since-observation' ? 'short' : 'full',
          }),
        { backend: 'android' },
      );
      return androidSnapshotPublicationInput(result);
    },
    back: (_mode) => backAndroid(device),
    home: () => homeAndroid(device),
    setOrientation: (orientation) => setAndroidOrientation(device, orientation),
    unlockOrientation: () => unlockAndroidOrientation(device),
    appSwitcher: () => appSwitcherAndroid(device),
    shake: () => shakeAndroidEmulator(device, runnerContext?.signal),
    lockScreen: () => lockAndroidScreen(device, runnerContext?.signal),
    unlockScreen: () => unlockAndroidScreen(device, runnerContext?.signal),
    lockScreenStatus: () => readAndroidLockScreenState(device, runnerContext?.signal),
    volumeUp: () => pressAndroidHardwareButton(device, 'volumeUp'),
    volumeDown: () => pressAndroidHardwareButton(device, 'volumeDown'),
    power: () => pressAndroidHardwareButton(device, 'power'),
    mute: () => pressAndroidHardwareButton(device, 'mute'),
    sleep: () => pressAndroidHardwareButton(device, 'sleep'),
    wake: () => pressAndroidHardwareButton(device, 'wake'),
    mediaPlayPause: () => pressAndroidHardwareButton(device, 'mediaPlayPause'),
    mediaNext: () => pressAndroidHardwareButton(device, 'mediaNext'),
    mediaPrevious: () => pressAndroidHardwareButton(device, 'mediaPrevious'),
    mediaRewind: () => pressAndroidHardwareButton(device, 'mediaRewind'),
    mediaFastForward: () => pressAndroidHardwareButton(device, 'mediaFastForward'),
    tvRemote: (button, durationMs) => pressAndroidTvRemote(device, button, durationMs),
    keyboardStatus: async () => ({ kind: 'ime-probe', ...(await getAndroidKeyboardState(device)) }),
    keyboardDismiss: async () => ({ kind: 'ime-probe', ...(await dismissAndroidKeyboard(device)) }),
    keyboardEnter: async () => {
      await pressAndroidEnter(device);
      return { kind: 'android-acknowledged' };
    },
    readClipboard: () => readAndroidClipboardText(device),
    writeClipboard: (text) => writeAndroidClipboardText(device, text),
    setSetting: (setting, state, appId, options) =>
      setAndroidSetting(device, setting, state, appId, options, runnerContext?.signal),
    readSetting: (setting) => readAndroidSetting(device, setting),
    // R59: Android's alert legs read the same presented accessibility tree `snapshot` publishes
    // and own their own polling, so the family supplies the node capture rather than the daemon.
    // The presentation pass matters: alert candidacy skips occlusion-blocked nodes, and only a
    // presented tree carries that annotation.
    readAlert: async () => await handleAndroidAlert(device, 'get', alertOptions()),
    awaitAlert: async (options) =>
      await handleAndroidAlert(device, 'wait', alertOptions(options?.timeoutMs)),
    acceptAlert: async (options) => {
      refuseAlertLabel(options);
      return await handleAndroidAlert(device, 'accept', alertOptions());
    },
    dismissAlert: async (options) => {
      refuseAlertLabel(options);
      return await handleAndroidAlert(device, 'dismiss', alertOptions());
    },
  };
  if (!provider) return interactor;
  return withMethodScope(interactor, (task) =>
    withAndroidAdbProvider(provider, { serial: device.id }, task),
  );
}
