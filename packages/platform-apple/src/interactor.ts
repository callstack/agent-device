import { assertScreenshotCaptureSupport } from '@agent-device/contracts/screenshot-runtime';
import { appleScreenshotCaptureCapabilities } from './screenshot-support.ts';
import { hasScopedAppleToolProvider } from './core/tool-provider.ts';
import { closeIosApp, openIosApp, openIosDevice } from './core/app-launch.ts';
import { readIosClipboardText, writeIosClipboardText } from './core/app-device-io.ts';
import { readIosSetting, setIosSetting } from './core/app-settings.ts';
import { captureScreenshotViaRunner, screenshotIos } from './core/screenshot.ts';
import { iosRunnerOverrides } from './interactions.ts';
import { appleRemotePressCommand } from './os/tvos/remote.ts';
import { macOsDesktop } from './core/macos-desktop.ts';
import { actOnAppleAlert, awaitAppleAlert, readAppleAlertStatus } from './alert.ts';
import { runAppleRunnerCommand } from './core/runner-client.ts';
import { isAppleFoldableSimulator, setAppleFoldableOrientation } from './foldable/orientation.ts';
import { createFoldHelper } from './foldable/fold-helper.ts';
import { shakeIosSimulator } from './navigation/shake.ts';
import { readIosSimulatorLockScreenState } from './navigation/lock-screen-status.ts';
import {
  withAppleRunnerProvider,
  type AppleRunnerCommandExecutor,
  type AppleRunnerProvider,
  type RunnerCommand,
} from '@agent-device/apple-runner';
import { toAppleTvRemoteButton } from '@agent-device/contracts/tv-remote';
import { KEYBOARD_RETURN_KEYS, type KeyboardReturnKey } from '@agent-device/contracts/keyboard';
import { SCREENSHOT_FULLSCREEN_REASONS } from '@agent-device/contracts/capture';
import {
  macOsHelperSurface,
  readMacOsAppBackend,
  type MacOsHelperSurface,
  type SessionSurface,
} from '@agent-device/contracts/session';
import { DEVICE_ROTATIONS, type DeviceRotation } from '@agent-device/contracts/device';
import { normalizeSnapshotScope } from '@agent-device/contracts/snapshot';
import { stampSnapshotIdentity } from '@agent-device/contracts/snapshot-producers';
import { withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import { isMacOs, isTvOsDevice, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { withMethodScope } from '@agent-device/kernel/scoped-provider';
import type { Point } from '@agent-device/kernel/snapshot';
import type {
  Interactor,
  RunnerCallOptions,
  RunnerContext,
  ScreenshotCaptureFacts,
  ScreenshotOptions,
  SnapshotOptions,
} from '@agent-device/contracts/interactor-types';
import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import {
  presentAppleRunnerSnapshot,
  type AppleRunnerSnapshotPresentation,
  readAppleSnapshotResult,
  type AppleRunnerSnapshotResult,
} from './snapshot-presentation.ts';
import { iosTargetActivationDisclosure } from '@agent-device/contracts/ios-target-activation';

const SNAPSHOT_RESPONSE_REASONS = {
  // The runner answered an observe-only snapshot request without an observe-only snapshot.
  observationUnavailable: { reason: 'observation-unavailable' },
  // XCTest returned a snapshot with no nodes on an iOS simulator.
  emptySnapshot: { reason: 'empty-snapshot' },
} as const satisfies ReasonTable<'snapshot'>;

export function createAppleInteractor(
  device: DeviceInfo,
  runnerContext: RunnerContext,
  host: HostEnvironment,
  runnerProvider?: AppleRunnerProvider | AppleRunnerCommandExecutor,
): Interactor {
  const env = host.env;
  const { overrides, runnerOpts } = iosRunnerOverrides(device, runnerContext, env);
  // The app-session backend the host selected through `AGENT_DEVICE_MACOS_APP_BACKEND`.
  const appBackend = isMacOs(device) ? readMacOsAppBackend((name) => env[name]) : 'xctest';
  const helperSurface = (surface: SessionSurface | undefined) =>
    isMacOs(device) ? macOsHelperSurface(surface, appBackend) : undefined;
  const withSurface = (surface: SessionSurface | undefined): RunnerCallOptions =>
    surface === undefined || surface === runnerOpts.surface
      ? runnerOpts
      : { ...runnerOpts, surface };
  const interactor: Interactor = {
    open: (app, options) =>
      openIosApp(device, app, {
        appBundleId: options?.appBundleId,
        launchConsole: options?.launchConsole,
        launchArgs: options?.launchArgs,
        terminateRunningApp: options?.terminateRunningApp,
        url: options?.url,
        runnerOptions: runnerOpts,
      }),
    openDevice: () => openIosDevice(device),
    close: (app) => closeIosApp(device, app, runnerOpts, env),
    screenshot: (outPath, options) =>
      runAppleScreenshot(
        device,
        outPath,
        options,
        withSurface(options?.surface),
        helperSurface(options?.surface ?? runnerContext.surface),
        env,
      ),
    snapshot: async (options) =>
      await captureAppleSnapshot(
        device,
        { ...options, appBundleId: options?.appBundleId ?? runnerContext.appBundleId },
        withSurface(options?.surface),
        helperSurface(options?.surface ?? runnerContext.surface),
        env,
      ),
    // The live text at a point: helper for a helper-routed macOS surface, XCTest runner for
    // every other Apple leaf.
    readTextAtPoint: async (point, input) => {
      const options = { ...input, appBundleId: input?.appBundleId ?? runnerContext.appBundleId };
      const helper = helperSurface(options?.surface ?? runnerContext.surface);
      return helper
        ? await readMacOsSurfaceTextAtPoint(
            point,
            helper,
            options?.appBundleId,
            options?.signal,
            env,
          )
        : await readRunnerTextAtPoint(device, point, options, withSurface(options?.surface));
    },
    // The XCTest runner's own text reading: it observes the live accessibility hierarchy
    // directly, so it answers without the cost — and without the pruning — of a tree capture.
    // Only a positive answer is authoritative; see `FindTextResult`.
    findText: async (text, options) => {
      const result = (await runAppleRunnerCommand(
        device,
        {
          command: 'findText',
          text,
          appBundleId: options?.appBundleId ?? runnerContext.appBundleId,
        },
        options?.signal ? { ...runnerOpts, signal: options.signal } : runnerOpts,
      )) as { found?: boolean };
      return { found: result?.found === true };
    },
    back: async (mode) => {
      if (isTvOsDevice(device)) {
        // tvOS focus-only navigation: the Menu button pops focus, not a coordinate tap.
        await runAppleRunnerCommand(
          device,
          appleRemotePressCommand('menu', runnerContext.appBundleId),
          runnerOpts,
        );
        return;
      }
      if (mode === 'system' && isMacOs(device)) {
        throw new AppError('UNSUPPORTED_OPERATION', 'macOS has no system back', {
          dispatched: 'no',
        });
      }
      // iOS has one back, whichever mode was asked: the navigation bar back button, else the verified
      // left-edge swipe.
      await runAppleRunnerCommand(
        device,
        { command: 'backInApp', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
    },
    home: async () => {
      if (isTvOsDevice(device)) {
        // tvOS focus-only navigation: the Home button drives the remote, not a tap.
        await runAppleRunnerCommand(
          device,
          appleRemotePressCommand('home', runnerContext.appBundleId),
          runnerOpts,
        );
        return;
      }
      // XCUIDevice's home press never reaches SpringBoard on a foldable simulator.
      if (await isAppleFoldableSimulator(device, runnerOpts.signal)) {
        return await createFoldHelper(device).pressHome(1, runnerOpts.signal);
      }
      await runAppleRunnerCommand(
        device,
        { command: 'home', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
    },
    setOrientation: async (orientation) => {
      if (await isAppleFoldableSimulator(device, runnerOpts.signal)) {
        return await setAppleFoldableOrientation(device, orientation, {
          signal: runnerOpts.signal,
        });
      }
      return await setRunnerOrientation(device, orientation, runnerContext, runnerOpts);
    },
    appSwitcher: async () => {
      if (await isAppleFoldableSimulator(device, runnerOpts.signal)) {
        return await createFoldHelper(device).pressHome(2, runnerOpts.signal);
      }
      await runAppleRunnerCommand(
        device,
        { command: 'appSwitcher', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
    },
    actionButton: async () => {
      await runAppleRunnerCommand(
        device,
        { command: 'actionButton', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
    },
    shake: () => shakeIosSimulator(device, runnerOpts.signal),
    lockScreen: async () => {
      await runAppleRunnerCommand(
        device,
        { command: 'lockScreen', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
    },
    unlockScreen: async () => {
      await runAppleRunnerCommand(
        device,
        { command: 'unlockScreen', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
    },
    lockScreenStatus: () => readIosSimulatorLockScreenState(device, runnerOpts.signal),
    // Volume presses reach the runner only on physical iPhone/iPad; the facts refuse every other
    // kind, and Apple exposes no power press at all, so no `power` member exists here.
    volumeUp: async () => {
      await runAppleRunnerCommand(
        device,
        { command: 'volumeUp', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
    },
    volumeDown: async () => {
      await runAppleRunnerCommand(
        device,
        { command: 'volumeDown', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
    },
    tvRemote: async (button, durationMs) => {
      await runAppleRunnerCommand(
        device,
        appleRemotePressCommand(
          toAppleTvRemoteButton(button),
          runnerContext.appBundleId,
          durationMs,
        ),
        runnerOpts,
      );
    },
    voiceOver: async () => {
      const result = await runAppleRunnerCommand(
        device,
        {
          command: 'voiceover',
          appBundleId: runnerContext.appBundleId,
        },
        runnerOpts,
      );
      const enabled = readRunnerBoolean(result, 'enabled');
      if (enabled === undefined) {
        throw new AppError(
          'COMMAND_FAILED',
          'The iOS runner returned an invalid VoiceOver result.',
        );
      }
      const speech = readRunnerString(result, 'speech');
      return enabled && speech ? { enabled, speech } : { enabled };
    },
    keyboardStatus: async () => {
      const result = await runAppleRunnerCommand(
        device,
        { command: 'keyboardStatus', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
      return {
        kind: 'keyboard',
        visible: readRunnerBoolean(result, 'visible') === true,
        returnKey: readRunnerKeyboardReturnKey(result),
        returnKeyLabel: readRunnerString(result, 'keyboardReturnKeyLabel'),
      };
    },
    keyboardDismiss: async () => {
      const result = await runAppleRunnerCommand(
        device,
        { command: 'keyboardDismiss', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
      return {
        kind: 'mechanism',
        wasVisible: readRunnerBoolean(result, 'wasVisible'),
        dismissed: readRunnerBoolean(result, 'dismissed'),
        visible: readRunnerBoolean(result, 'visible'),
        mechanism: readRunnerString(result, 'keyboardDismissMechanism'),
      };
    },
    keyboardPress: async (press) => {
      await runAppleRunnerCommand(
        device,
        { command: 'keyboardPress', appBundleId: runnerContext.appBundleId, keyboardPress: press },
        runnerOpts,
      );
    },
    keyboardEnter: async () => {
      const result = await runAppleRunnerCommand(
        device,
        { command: 'keyboardReturn', appBundleId: runnerContext.appBundleId },
        runnerOpts,
      );
      return {
        kind: 'visibility-echo',
        visible: readRunnerBoolean(result, 'visible'),
        wasVisible: readRunnerBoolean(result, 'wasVisible'),
      };
    },
    readClipboard: () => readIosClipboardText(device),
    writeClipboard: (text) => writeIosClipboardText(device, text, runnerOpts),
    setSetting: (setting, state, appId, options) =>
      setIosSetting(device, setting, state, appId, options, env, runnerOpts),
    readSetting: (setting) => readIosSetting(device, setting),
    readAlert: (options) =>
      readAppleAlertStatus(
        device,
        withSurface(options?.surface),
        { ...options, appBundleId: options?.appBundleId ?? runnerContext.appBundleId },
        env,
      ),
    awaitAlert: (options) =>
      awaitAppleAlert(
        device,
        withSurface(options?.surface),
        { ...options, appBundleId: options?.appBundleId ?? runnerContext.appBundleId },
        env,
      ),
    acceptAlert: (options) =>
      actOnAppleAlert(
        device,
        withSurface(options?.surface),
        'accept',
        { ...options, appBundleId: options?.appBundleId ?? runnerContext.appBundleId },
        env,
      ),
    dismissAlert: (options) =>
      actOnAppleAlert(
        device,
        withSurface(options?.surface),
        'dismiss',
        { ...options, appBundleId: options?.appBundleId ?? runnerContext.appBundleId },
        env,
      ),
    ...overrides,
  };
  const served =
    appBackend === 'native' ? macOsNativeAppInteractor(interactor, runnerContext, env) : interactor;
  if (!runnerProvider) return served;
  return withInjectedAppleRunnerTransport(
    device,
    runnerContext,
    runnerOpts,
    served,
    runnerProvider,
  );
}

async function captureAppleSnapshot(
  device: DeviceInfo,
  options: SnapshotOptions | undefined,
  runnerOpts: RunnerCallOptions,
  helper: MacOsHelperSurface | undefined,
  env: Readonly<EnvMap>,
) {
  if (helper) {
    return await macOsDesktop().captureSurfaceSnapshot(
      { ...options, surface: helper },
      options?.signal,
      env,
    );
  }
  return await captureAppleRunnerSnapshot(device, options, runnerOpts);
}

async function captureAppleRunnerSnapshot(
  device: DeviceInfo,
  options: SnapshotOptions | undefined,
  runnerOpts: RunnerCallOptions,
) {
  const captured = readAppleSnapshotResult(
    await withDiagnosticTimer(
      'snapshot_capture',
      async () =>
        await runAppleRunnerCommand(
          device,
          runnerSnapshotCommand(options),
          mergeRunnerCallSignal(runnerOpts, options?.signal),
        ),
      { backend: 'xctest' },
    ),
    device,
  );
  assertSnapshotObservationResponse(options, captured);
  assertReportedRunnerSnapshotNodes(device, options, captured);
  const result = await withFirstRequestRepair(captured);
  const warnings = runnerSnapshotWarnings(result);
  const presentation = presentRunnerSnapshotForDevice(device, options, result);
  return stampSnapshotIdentity(
    {
      nodes: presentation.nodes,
      truncated: result.truncated ?? false,
      ...(presentation.viewport ? { viewport: presentation.viewport } : {}),
      ...(result.quality ? { quality: result.quality } : {}),
      ...(result.qualityNotes ? { qualityNotes: result.qualityNotes } : {}),
      ...(result.systemSurface ? { systemSurface: result.systemSurface } : {}),
      ...(result.presentedSurface ? { presentedSurface: result.presentedSurface } : {}),
      ...(result.keyboard ? { keyboard: result.keyboard } : {}),
      ...(result.targetActivation ? { targetActivation: result.targetActivation } : {}),
      ...(result.observation ? { observation: result.observation } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    { backend: 'xctest', producer: 'apple-runner' },
  );
}

/** A later capture of one request can repair the app again; the answer names the first repair only. */
async function withFirstRequestRepair(
  result: AppleRunnerSnapshotResult,
): Promise<AppleRunnerSnapshotResult> {
  if (!result.targetActivation) return result;
  const { firstTargetActivation } = await import('@agent-device/host-kit/target-activation-scope');
  return { ...result, targetActivation: firstTargetActivation() ?? result.targetActivation };
}

function runnerSnapshotCommand(options: SnapshotOptions | undefined): RunnerCommand {
  const { appBundleId, interactiveOnly, preferredBackend, customActions, depth, scope, raw } =
    options ?? {};
  return {
    command: 'snapshot',
    appBundleId,
    interactiveOnly,
    preferredBackend,
    customActions,
    ...(options?.observeOnly === true ? { observeOnly: true } : {}),
    depth,
    scope,
    raw,
  };
}

function assertSnapshotObservationResponse(
  options: SnapshotOptions | undefined,
  result: AppleRunnerSnapshotResult,
): void {
  if (options?.observeOnly !== true) return;
  if (result.observation && !result.targetActivation) return;
  throw new AppError('COMMAND_FAILED', 'Runner did not return an observe-only snapshot.', {
    reason: SNAPSHOT_RESPONSE_REASONS.observationUnavailable.reason,
  });
}

/**
 * A runner capture reporting no nodes is a failure unless the caller's own scope justifies it: an
 * empty scoped capture is what `--scope` asked for, and a sparse-quality capture already says so.
 */
function assertReportedRunnerSnapshotNodes(
  device: DeviceInfo,
  options: SnapshotOptions | undefined,
  result: AppleRunnerSnapshotResult,
) {
  if ((result.nodes?.length ?? 0) > 0) return;
  if (acceptsEmptyScopedSnapshot(options, result)) return;
  if (device.kind !== 'simulator') return;
  throw new AppError('COMMAND_FAILED', 'XCTest snapshot returned 0 nodes on iOS simulator.', {
    reason: SNAPSHOT_RESPONSE_REASONS.emptySnapshot.reason,
    ...(result.quality ? { snapshotQuality: result.quality } : {}),
  });
}

/**
 * Agent-facing warnings for a runner capture: a legacy runner's message text when it carried no
 * quality verdict, and the disclosure when this capture's own command had to bring the session app
 * back to the foreground (#2682).
 */
function runnerSnapshotWarnings(result: AppleRunnerSnapshotResult): string[] {
  const warnings: string[] = [];
  if (result.viewportEvidence && result.viewportEvidence.kind !== 'reported') {
    warnings.push(
      'This snapshot cannot establish the window origin on screen. Coordinate-derived element interactions are unavailable until a capture measures the viewport.',
    );
  }
  if (!result.quality && result.message) warnings.push(result.message);
  if (result.targetActivation)
    warnings.push(iosTargetActivationDisclosure(result.targetActivation));
  if (result.springboardOverlay) {
    warnings.push(
      'SpringBoard covers the session app (such as Control Center, Notification Center, or a full-screen overlay), so this snapshot shows the app behind it. Run `open --surface springboard`, then snapshot to inspect or interact with the overlay.',
    );
  }
  return warnings;
}

function presentRunnerSnapshotForDevice(
  device: DeviceInfo,
  options: SnapshotOptions | undefined,
  result: AppleRunnerSnapshotResult,
): AppleRunnerSnapshotPresentation {
  // The desktop runner's nodes are already presented and carry absolute window-space rects, which
  // no single box describes (#3182); the macOS surface capture publishes its own space instead.
  if (isMacOs(device)) return { nodes: result.nodes ?? [] };
  return presentAppleRunnerSnapshot(device, options, result);
}

function acceptsEmptyScopedSnapshot(
  options: SnapshotOptions | undefined,
  result: AppleRunnerSnapshotResult,
): boolean {
  if (normalizeSnapshotScope(options?.scope) === null) return false;
  if (result.quality) return result.quality.state !== 'sparse';
  return (
    result.presentedSurface === 'presented' &&
    result.qualityPayload?.truncated === false &&
    result.qualityPayload.nodes.length > 0
  );
}

function mergeRunnerCallSignal(
  options: RunnerCallOptions,
  signal: AbortSignal | undefined,
): RunnerCallOptions {
  if (!signal) return options;
  return {
    ...options,
    signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
  };
}

function readRunnerBoolean(result: Record<string, unknown>, key: string): boolean | undefined {
  const value = result[key];
  return typeof value === 'boolean' ? value : undefined;
}

function readRunnerString(result: Record<string, unknown>, key: string): string | undefined {
  const value = result[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * The kinds this owner can answer with: the shared vocabulary without `none`, which only Android's
 * `IME_ACTION_NONE` reading establishes. Derived from it rather than restated, so one list owns the
 * words.
 */
const APPLE_KEYBOARD_RETURN_KEYS = KEYBOARD_RETURN_KEYS.filter(
  (key): key is Exclude<KeyboardReturnKey, 'none'> => key !== 'none',
);

/**
 * The return key the runner named, degraded to `unknown` when the wire carries a value this owner
 * cannot answer with: an older runner must not publish a kind the command's contract disallows, and
 * `none` is one — Apple has no reading that establishes a field offers no action key, so a runner
 * that answers it is not speaking this vocabulary. Absent is absent — a hidden keyboard reports no
 * key — which the caller keeps distinct.
 */
function readRunnerKeyboardReturnKey(
  result: Record<string, unknown>,
): Exclude<KeyboardReturnKey, 'none'> | undefined {
  const value = readRunnerString(result, 'keyboardReturnKey');
  if (value === undefined) return undefined;
  return (APPLE_KEYBOARD_RETURN_KEYS as readonly string[]).includes(value)
    ? (value as Exclude<KeyboardReturnKey, 'none'>)
    : 'unknown';
}

async function setRunnerOrientation(
  device: DeviceInfo,
  orientation: DeviceRotation,
  runnerContext: RunnerContext,
  runnerOpts: RunnerCallOptions,
): Promise<{ orientation: DeviceRotation }> {
  const result = await runAppleRunnerCommand(
    device,
    // `rotate` is the runner-protocol command name (its own namespace); the
    // CLI-facing command/method is `orientation`.
    { command: 'rotate', orientation, appBundleId: runnerContext.appBundleId },
    runnerOpts,
  );
  const observed = readRunnerOrientation(result);
  if (observed !== orientation) {
    throw new AppError(
      'COMMAND_FAILED',
      `iOS runner observed ${observed} after requesting ${orientation}`,
      { requestedOrientation: orientation, observedOrientation: observed },
    );
  }
  return { orientation: observed };
}

function readRunnerOrientation(result: Record<string, unknown>): DeviceRotation {
  const orientation = result.orientation;
  if (typeof orientation === 'string' && DEVICE_ROTATIONS.includes(orientation as DeviceRotation)) {
    return orientation as DeviceRotation;
  }
  throw new AppError('COMMAND_FAILED', 'iOS runner returned an invalid orientation result', {
    orientation,
  });
}

/**
 * Partitions the interactor for an injected provider transport. Its unique
 * jobs are the local-tooling rejection and in-process scoping for interactors
 * composed OUTSIDE a daemon request (on daemon requests the request-boundary
 * `appleRunnerProvider` resolver scopes the same transport around everything):
 * runner-command methods run inside the provider scope, while methods backed
 * by Apple tooling require a scoped tool provider so remote execution cannot reach local tools.
 */
function withInjectedAppleRunnerTransport(
  device: DeviceInfo,
  runnerContext: RunnerContext,
  runnerOpts: RunnerCallOptions,
  interactor: Interactor,
  runnerProvider: AppleRunnerProvider | AppleRunnerCommandExecutor,
): Interactor {
  const providerInteractor: Interactor = {
    ...interactor,
    open: async (...args) => {
      if (!hasScopedAppleToolProvider()) rejectLocalAppleToolMethod('open');
      return await interactor.open(...args);
    },
    openDevice: async (...args) => {
      if (!hasScopedAppleToolProvider()) rejectLocalAppleToolMethod('openDevice');
      return await interactor.openDevice(...args);
    },
    close: async (...args) => {
      if (!hasScopedAppleToolProvider()) rejectLocalAppleToolMethod('close');
      return await interactor.close(...args);
    },
    screenshot: async (...args) => {
      if (!hasScopedAppleToolProvider()) rejectLocalAppleToolMethod('screenshot');
      return await interactor.screenshot(...args);
    },
    readClipboard: async (...args) => {
      if (!hasScopedAppleToolProvider()) rejectLocalAppleToolMethod('readClipboard');
      return await interactor.readClipboard!(...args);
    },
    setSetting: async (...args) => {
      if (!hasScopedAppleToolProvider()) rejectLocalAppleToolMethod('setSetting');
      return await interactor.setSetting(...args);
    },
    readSetting: async (...args) => {
      if (!hasScopedAppleToolProvider()) rejectLocalAppleToolMethod('readSetting');
      return await interactor.readSetting!(...args);
    },
    shake: async (...args) => {
      if (!hasScopedAppleToolProvider()) rejectLocalAppleToolMethod('shake');
      return await interactor.shake!(...args);
    },
    lockScreenStatus: async () => {
      if (!hasScopedAppleToolProvider()) rejectLocalAppleToolMethod('lockScreenStatus');
      return await interactor.lockScreenStatus!();
    },
    // The foldable probe and HID dispatch use local tooling; a provider device keeps the runner.
    setOrientation: async (orientation) =>
      await setRunnerOrientation(device, orientation, runnerContext, runnerOpts),
  };
  return withMethodScope(providerInteractor, (task) =>
    withAppleRunnerProvider(
      runnerProvider,
      { deviceId: device.id, requestId: runnerContext.requestId },
      task,
    ),
  );
}

function rejectLocalAppleToolMethod(method: string): never {
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    `${method} uses local Apple tooling (simctl/devicectl), which an injected runner transport cannot reach; the provider session must supply its own ${method} implementation.`,
  );
}

async function runAppleScreenshot(
  device: DeviceInfo,
  outPath: string,
  options: ScreenshotOptions = {},
  runnerOpts: RunnerCallOptions,
  helper: MacOsHelperSurface | undefined,
  env: Readonly<EnvMap>,
): Promise<ScreenshotCaptureFacts> {
  await assertScreenshotCaptureSupport(
    options,
    appleScreenshotCaptureCapabilities(device, options, helper),
  );
  if (helper) {
    if (options.fullscreen) {
      throw new AppError(
        'INVALID_ARGS',
        `screenshot --fullscreen is not accepted on the macOS ${helper} surface: its capture frame is fixed`,
        {
          reason: SCREENSHOT_FULLSCREEN_REASONS.macOsHelperSurfaceFixedFrame.reason,
          surface: helper,
        },
      );
    }
    await macOsDesktop().screenshot(outPath, {
      surface: helper,
      ...(helper === 'app' ? { bundleId: options.appBundleId } : {}),
      signal: runnerOpts.signal,
      env,
    });
    return {};
  }
  if (options.captureBackend === 'runner') {
    // Runner capture returns the XCTest surface as-is; density normalization belongs only to the
    // simctl capture pipeline. Of this branch's targets, only an iOS simulator capture waits for a
    // status bar window: physical-device and macOS captures take none.
    await captureScreenshotViaRunner(
      device,
      outPath,
      options.appBundleId,
      options.fullscreen,
      runnerOpts,
      env,
    );
    return device.kind === 'simulator' ? { simulatorCaptureSource: 'xctest' } : {};
  }
  return await screenshotIos(device, outPath, {
    env,
    appBundleId: options.appBundleId,
    pixelDensity: options.pixelDensity,
    screenMask: options.screenMask,
    fullscreen: options.fullscreen,
    runnerOptions: runnerOpts,
    normalizeStatusBar: options.normalizeStatusBar,
    skipIosSimulatorBootCheck: options.skipIosSimulatorBootCheck,
  });
}

async function readMacOsSurfaceTextAtPoint(
  point: Point,
  surface: MacOsHelperSurface,
  appBundleId: string | undefined,
  signal: AbortSignal | undefined,
  env: Readonly<EnvMap>,
): Promise<string | undefined> {
  const result = await macOsDesktop().readTextAtPoint(point.x, point.y, {
    bundleId: appBundleId,
    surface,
    signal,
    env,
  });
  return result.text;
}

async function readRunnerTextAtPoint(
  device: DeviceInfo,
  point: Point,
  options: { appBundleId?: string; signal?: AbortSignal } | undefined,
  runnerOpts: RunnerCallOptions,
): Promise<string | undefined> {
  const result = await runAppleRunnerCommand(
    device,
    { command: 'readText', x: point.x, y: point.y, appBundleId: options?.appBundleId },
    options?.signal ? { ...runnerOpts, signal: options.signal } : runnerOpts,
  );
  if (typeof result.text === 'string') return result.text;
  // The runner answers `message` when it reached the element but rendered no readable text.
  return typeof result.message === 'string' ? result.message : undefined;
}

/**
 * The macOS interactor of the native backend. It is assembled member by member so that nothing
 * reaches the XCTest runner: the installed macOS leaf serves the actions on the session app through
 * its helper, and only members whose macOS implementation uses local tooling or the helper are taken
 * from `base`. Each action asks the leaf when it runs, so it uses the tools of the request it runs in.
 */
function macOsNativeAppInteractor(
  base: Interactor,
  context: RunnerContext,
  env: Readonly<EnvMap>,
): Interactor {
  const native = async () => await macOsDesktop().nativeAppActions(base, context, env);
  return {
    open: base.open,
    openDevice: base.openDevice,
    close: base.close,
    screenshot: base.screenshot,
    snapshot: base.snapshot,
    readTextAtPoint: base.readTextAtPoint,
    readClipboard: base.readClipboard,
    writeClipboard: base.writeClipboard,
    setSetting: base.setSetting,
    readAlert: base.readAlert,
    awaitAlert: base.awaitAlert,
    acceptAlert: base.acceptAlert,
    dismissAlert: base.dismissAlert,
    tap: async (...args) => await (await native()).tap(...args),
    pressPoint: async (...args) => await (await native()).pressPoint(...args),
    longPress: async (...args) => await (await native()).longPress(...args),
    focus: async (...args) => await (await native()).focus(...args),
    type: async (...args) => await (await native()).type(...args),
    fill: async (...args) => await (await native()).fill(...args),
    scroll: async (...args) => await (await native()).scroll(...args),
    back: async (...args) => await (await native()).back(...args),
    setOrientation: async (...args) => await (await native()).setOrientation(...args),
  };
}
