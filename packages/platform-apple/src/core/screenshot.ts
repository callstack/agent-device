import path from 'node:path';
import { isMacOs, type DeviceInfo } from '@agent-device/kernel/device';
import type { ScreenshotScreenMask } from '@agent-device/contracts/capture';
import { assertScreenshotCaptureSupport } from '@agent-device/contracts/screenshot-runtime';
import { appleScreenshotCaptureCapabilities } from '../screenshot-support.ts';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { copyHostFile, writeHostBinaryFile } from '@agent-device/host-kit/host-file';
import { simulatorDisplay } from '../simulator-display/runtime.ts';
import { copySimulatorFileToHost } from './simulator-files.ts';
import { Deadline, retryWithPolicy } from '@agent-device/host-kit/retry';
import { AppError, asAppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import {
  readRunnerScreenCaptureMetadata,
  type RunnerScreenCaptureMetadata,
} from '@agent-device/contracts/screen-capture-contract';
import type { ScreenshotCaptureFacts } from '@agent-device/contracts/interactor-types';

import { resizePngFile } from '@agent-device/capture-kit/png-resize';
import { readPngSize } from '@agent-device/capture-kit/png-size';
import { resolvedWithinGrace } from '@agent-device/capture-kit/capture-fact-grace';
import {
  computeDensityScaledScreenshotSize,
  resolveScreenshotPixelDensity,
} from '@agent-device/capture-kit/screenshot-density';
import {
  IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS,
  IOS_SIMULATOR_SCREENSHOT_RETRY_BASE_DELAY_MS,
  IOS_SIMULATOR_SCREENSHOT_RETRY_MAX_ATTEMPTS,
  IOS_SIMULATOR_SCREENSHOT_RETRY_MAX_DELAY_MS,
  IOS_SIMULATOR_SCREENSHOT_ROTATION_GRACE_MS,
  IOS_SIMULATOR_SCREENSHOT_ROTATION_PROBE_TIMEOUT_MS,
  IOS_SIMULATOR_SCREENSHOT_SCALE_TIMEOUT_MS,
  IOS_SIMULATOR_SCREENSHOT_STATE_PROBE_TIMEOUT_MS,
  IOS_SIMULATOR_SCREENSHOT_TIMEOUT_MS,
} from './config.ts';
import { runAppleRunnerCommand } from './runner-client.ts';
import {
  resolveRunnerContainerBundleIds,
  type AppleRunnerCommandOptions,
} from '@agent-device/apple-runner';
import {
  pendingStatusBarRepaint,
  withNormalizedSimulatorStatusBar,
  withSimulatorStatusBarHeld,
} from './screenshot-status-bar.ts';
import {
  appleSimulatorDisplayArgvFragment,
  knownAppleMultiScreen,
  resolveAppleCaptureTarget,
  type AppleCaptureTarget,
  type AppleDeviceDisplay,
} from './display-inventory.ts';
import { ensureBootedSimulator, readSimulatorBootState } from './simulator.ts';
import { runSimctlForDevice } from './simctl-execution.ts';
import { SIMCTL_SHUTDOWN_STATE } from './simctl.ts';
import { extractAppleToolErrorMeta } from './tool-diagnostics.ts';
import { resolveAppleToolProvider, SIMCTL_REASONS } from './tool-provider.ts';
import { isCommandTimeoutError } from '@agent-device/host-kit/command';
import { resolveIosPhysicalDeviceControl } from './physical-device-control.ts';

type SimulatorScreenshotFlowDeps = {
  ensureBooted: (device: DeviceInfo) => Promise<void>;
  /**
   * Runs `capture` while it owns the simulator's status bar: normalized to the deterministic state,
   * with the caller's overrides restored afterwards. One capture per simulator at a time.
   */
  withNormalizedStatusBar: <T>(
    device: DeviceInfo,
    capture: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  /**
   * Runs `capture` while it owns the simulator's status bar, without changing the bar. It still
   * waits: a capture that normalizes shows the deterministic state while it is in flight.
   */
  withStatusBarHeld: <T>(
    device: DeviceInfo,
    capture: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  /**
   * Whether a resolved panel table for this device listed one integrated panel. Such a capture
   * never names a display, so its panel table read only supplies the rotation and runs beside it.
   */
  isKnownSinglePanel: (device: DeviceInfo) => boolean;
  resolveCaptureTarget: (
    device: DeviceInfo,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<AppleCaptureTarget>;
  captureWithRetry: (
    device: DeviceInfo,
    outPath: string,
    screenMask: ScreenshotScreenMask | undefined,
    display: AppleDeviceDisplay | undefined,
  ) => Promise<void>;
  /**
   * Rescales the captured file to the requested density using the scale of the image that was
   * actually taken. `sourcePixelDensity` is that image's own measured scale — the panel the host
   * named for a `simctl` capture, or what the runner reported for a runner capture. Undefined means
   * nobody measured the source: a single-panel `simctl` capture, or a multi-panel device whose
   * display inventory never resolved, and the scale probe is the answer either way.
   */
  normalizeDensity: (
    device: DeviceInfo,
    outPath: string,
    pixelDensity: number | undefined,
    sourcePixelDensity: number | undefined,
  ) => Promise<void>;
  captureWithRunner: (
    device: DeviceInfo,
    outPath: string,
    appBundleId: string | undefined,
    fullscreen: boolean | undefined,
    runnerOptions: AppleRunnerCommandOptions | undefined,
    env: Readonly<EnvMap>,
  ) => Promise<RunnerScreenCaptureMetadata | undefined>;
  shouldFallbackToRunner: (error: unknown) => boolean;
};

type SimulatorScreenshotFlowOptions = {
  /** The calling runtime's host environment; runner-container configuration is read from it. */
  env: Readonly<EnvMap>;
  appBundleId?: string;
  fullscreen?: boolean;
  pixelDensity?: number;
  screenMask?: ScreenshotScreenMask;
  normalizeStatusBar?: boolean;
  runnerOptions?: AppleRunnerCommandOptions;
  skipIosSimulatorBootCheck?: boolean;
  deps?: Partial<SimulatorScreenshotFlowDeps>;
};

const defaultSimulatorScreenshotFlowDeps: SimulatorScreenshotFlowDeps = {
  ensureBooted: ensureBootedSimulator,
  withNormalizedStatusBar: withNormalizedSimulatorStatusBar,
  withStatusBarHeld: withSimulatorStatusBarHeld,
  isKnownSinglePanel: (device) => knownAppleMultiScreen(device) === false,
  resolveCaptureTarget: resolveAppleCaptureTarget,
  captureWithRetry: captureSimulatorScreenshotWithRetry,
  normalizeDensity: normalizeIosSimulatorScreenshotDensity,
  captureWithRunner: captureScreenshotViaRunner,
  shouldFallbackToRunner: shouldRetryIosSimulatorScreenshot,
};

const iosSimulatorMainScreenScaleCache = new Map<string, number>();
const iosSimulatorRunnerBundleCache = new Map<string, string>();

export async function screenshotIos(
  device: DeviceInfo,
  outPath: string,
  options: Omit<SimulatorScreenshotFlowOptions, 'deps'>,
): Promise<ScreenshotCaptureFacts> {
  await assertScreenshotCaptureSupport(options, appleScreenshotCaptureCapabilities(device, {}));
  if (isMacOs(device)) {
    await captureScreenshotViaRunner(
      device,
      outPath,
      options.appBundleId,
      options.fullscreen,
      options.runnerOptions,
      options.env,
    );
    return {};
  }
  if (device.kind === 'simulator') {
    return await captureSimulatorScreenshotWithFallback(device, outPath, options);
  }

  return await resolveIosPhysicalDeviceControl(device).captureScreenshot(device, outPath, {
    appBundleId: options.appBundleId,
    fullscreen: options.fullscreen,
    runnerOptions: options.runnerOptions,
    runRunnerCommand: runAppleRunnerCommand,
    env: options.env,
  });
}

export async function captureSimulatorScreenshotWithFallback(
  device: DeviceInfo,
  outPath: string,
  options: SimulatorScreenshotFlowOptions,
): Promise<ScreenshotCaptureFacts> {
  await assertScreenshotCaptureSupport(options, appleScreenshotCaptureCapabilities(device, {}));
  if (device.kind !== 'simulator') {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'Simulator screenshot fallback flow supports only iOS simulators',
    );
  }

  const deps = { ...defaultSimulatorScreenshotFlowDeps, ...(options.deps ?? {}) };

  if (!options.skipIosSimulatorBootCheck) {
    await deps.ensureBooted(device);
  }
  const signal = options.runnerOptions?.signal;
  const read =
    options.normalizeStatusBar || options.screenMask ? undefined : simulatorDisplay.resolve();
  let plan =
    read && deps.isKnownSinglePanel(device)
      ? undefined
      : await planCaptureTarget(device, deps, signal);
  const captureAndNormalize = async (display: AppleDeviceDisplay | undefined) => {
    await deps.captureWithRetry(device, outPath, options.screenMask, display);
    await deps.normalizeDensity(device, outPath, options.pixelDensity, display?.pointScale);
  };
  const mayRecoverSkippedBootCheck = async (error: unknown): Promise<boolean> => {
    if (!options.skipIosSimulatorBootCheck) return false;
    // A canceled request is terminal: it must not boot a simulator or start another capture.
    if (isRequestCanceledError(error)) return false;
    // The probe answers from the tool's state listing, so a probe that itself got canceled stays
    // terminal rather than becoming an unknown state; anything else it cannot read keeps the
    // capture's own failure, unchanged, as the answer the caller sees.
    return await observesSimulatorShutdown(device, error, options.runnerOptions?.signal);
  };

  const canUseRunner = async (error: unknown) => {
    if (options.screenMask !== undefined || !deps.shouldFallbackToRunner(error)) return false;
    const { isNativeOnlyIosSimulator } = await import('../simulator-native-only.ts');
    return !isNativeOnlyIosSimulator(device);
  };

  const captureWithFallback = async (
    display: AppleDeviceDisplay | undefined,
  ): Promise<'simctl' | 'xctest'> => {
    if (resolveAppleToolProvider().simulatorScreenshotBackend !== 'runner') {
      try {
        await captureAndNormalize(display);
        return 'simctl';
      } catch (error) {
        let screenshotError = error;
        if (await mayRecoverSkippedBootCheck(error)) {
          await deps.ensureBooted(device);
          try {
            await captureAndNormalize(display);
            return 'simctl';
          } catch (retryError) {
            screenshotError = retryError;
          }
        }
        if (!(await canUseRunner(screenshotError))) throw screenshotError;
        emitScreenshotFallbackDiagnostic(device, 'simctl_screenshot', screenshotError);
      }
    }
    const captured = await deps.captureWithRunner(
      device,
      outPath,
      options.appBundleId,
      options.fullscreen,
      options.runnerOptions,
      options.env,
    );
    // The runner captures the display that actually hosts the app and reports the scale it encoded
    // that image at, so normalization reads the source instead of applying a panel the host guessed.
    // A runner that reports nothing measured nothing: the probe stays the pre-panel answer rather
    // than borrowing a scale from a panel nobody captured (#2728).
    await deps.normalizeDensity(device, outPath, options.pixelDensity, captured?.pixelsPerPoint);
    return 'xctest';
  };

  const simulatorPixelsPerPoint = resolveScreenshotPixelDensity(options.pixelDensity);
  const holdStatusBar =
    options.normalizeStatusBar === true ? deps.withNormalizedStatusBar : deps.withStatusBarHeld;
  try {
    const facts = await holdStatusBar<ScreenshotCaptureFacts>(
      device,
      async () => {
        if (read && deps.isKnownSinglePanel(device)) {
          await pendingStatusBarRepaint(device);
          signal?.throwIfAborted();
          const frame = await read(device, simulatorPixelsPerPoint, signal);
          signal?.throwIfAborted();
          if (frame) {
            try {
              await writeHostBinaryFile(outPath, frame.png);
            } catch (error) {
              throw asAppError(error, 'COMMAND_FAILED');
            }
            return {
              simulatorPixelsPerPoint,
              simulatorCaptureSource: 'display',
              displayRotation: frame.displayRotation,
            };
          }
        }
        plan ??= await planCaptureTarget(device, deps, signal);
        return {
          simulatorPixelsPerPoint,
          simulatorCaptureSource: await captureWithFallback(plan.display),
        };
      },
      signal,
    );
    // A display frame reports its own rotation. The standard path waits outside the lock.
    if (facts.simulatorCaptureSource === 'display') return facts;
    return { ...(await plan?.readCaptureFacts()), ...facts };
  } finally {
    plan?.cancelRotationRead();
  }
}

type CaptureTargetPlan = {
  display: AppleDeviceDisplay | undefined;
  /** The facts to report once the image is written and the status bar is released. */
  readCaptureFacts: () => Promise<ScreenshotCaptureFacts>;
  /** Stops a rotation read that runs beside the capture. */
  cancelRotationRead: () => void;
};

/**
 * Decides which display the capture names and how its rotation is read. A foldable's lit panel
 * changes when it folds, so a device not known to be single-panel reads its panel table before
 * every capture. A known single-panel capture never names a display, so its read only supplies
 * the rotation and runs beside the capture.
 */
async function planCaptureTarget(
  device: DeviceInfo,
  deps: SimulatorScreenshotFlowDeps,
  signal: AbortSignal | undefined,
): Promise<CaptureTargetPlan> {
  if (!deps.isKnownSinglePanel(device)) {
    const { display, displayRotation } = await deps.resolveCaptureTarget(device);
    const facts: ScreenshotCaptureFacts = displayRotation ? { displayRotation } : {};
    return { display, readCaptureFacts: async () => facts, cancelRotationRead: () => {} };
  }
  const probeController = new AbortController();
  const rotation = deps
    .resolveCaptureTarget(device, {
      timeoutMs: IOS_SIMULATOR_SCREENSHOT_ROTATION_PROBE_TIMEOUT_MS,
      signal: signal ? AbortSignal.any([signal, probeController.signal]) : probeController.signal,
    })
    .then(
      (target) => {
        if (target.display) emitSinglePanelCountStaleDiagnostic(device, target.display.name);
        return target.displayRotation;
      },
      (error: unknown) => {
        // A multi-panel table that names no panel refuses; this capture still went out unnamed.
        if (error instanceof AppError && error.details?.reason === 'capture-panel-unidentified') {
          emitSinglePanelCountStaleDiagnostic(device, undefined);
        }
        return undefined;
      },
    );
  return {
    display: undefined,
    readCaptureFacts: async () => {
      try {
        const displayRotation = await resolvedWithinGrace(
          rotation,
          IOS_SIMULATOR_SCREENSHOT_ROTATION_GRACE_MS,
        );
        return displayRotation ? { displayRotation } : {};
      } finally {
        probeController.abort();
      }
    },
    cancelRotationRead: () => probeController.abort(),
  };
}

/**
 * The read resolved a multi-panel table, so this capture went out without the display it needed.
 * That read already recorded the multi-panel verdict, so the next capture reads the table first.
 */
function emitSinglePanelCountStaleDiagnostic(device: DeviceInfo, display: string | undefined) {
  emitDiagnostic({
    level: 'warn',
    phase: 'apple_display_single_panel_count_stale',
    data: {
      deviceId: device.id,
      ...(display ? { display } : {}),
      hint: 'The device was known to have one panel, but its panel table now lists several, so this capture named no panel and may show a dark one. Retake the screenshot; the next capture reads the panel table first.',
    },
  });
}

export async function captureSimulatorScreenshotWithRetry(
  device: DeviceInfo,
  outPath: string,
  screenMask: ScreenshotScreenMask | undefined,
  display?: AppleDeviceDisplay,
): Promise<void> {
  const deadline = Deadline.fromTimeoutMs(IOS_SIMULATOR_SCREENSHOT_TIMEOUT_MS);
  const argv = [
    'io',
    device.id,
    'screenshot',
    ...(screenMask === 'black' ? ['--mask=black'] : []),
    ...appleSimulatorDisplayArgvFragment(display),
    outPath,
  ];
  await retryWithPolicy(
    async ({ deadline: attemptDeadline }) => {
      await runSimctlForDevice(device, argv, {
        timeoutMs: Math.max(
          1_000,
          attemptDeadline?.remainingMs() ?? IOS_SIMULATOR_SCREENSHOT_TIMEOUT_MS,
        ),
      });
    },
    {
      maxAttempts: IOS_SIMULATOR_SCREENSHOT_RETRY_MAX_ATTEMPTS,
      baseDelayMs: IOS_SIMULATOR_SCREENSHOT_RETRY_BASE_DELAY_MS,
      maxDelayMs: IOS_SIMULATOR_SCREENSHOT_RETRY_MAX_DELAY_MS,
      jitter: 0.2,
      shouldRetry: (error) => shouldRetryIosSimulatorScreenshot(error),
    },
    {
      deadline,
      phase: 'ios_simulator_screenshot',
      classifyReason: readSimulatorScreenshotFailureReason,
    },
  );
}

/** The runner renders this target's screen the way `simctl io screenshot` does, through the simulator. */
function capturesThroughSimulatorStatusBar(device: DeviceInfo): boolean {
  return device.kind === 'simulator' && !isMacOs(device);
}

/** The runner reaches this target through the physical-device control rather than the runner app. */
function capturesThroughPhysicalDeviceControl(device: DeviceInfo): boolean {
  return device.kind === 'device' && !isMacOs(device);
}

/**
 * Captures through the runner backend. An iOS simulator's runner capture renders the same screen a
 * simctl capture does, so it takes the same status bar reservation: while another capture
 * normalizes the bar, this one would otherwise copy an image of the temporary 9:41 overrides. This
 * reservation covers the runner capture alone; the density normalization the fallback flow applies
 * afterwards is covered by that flow's own hold, and a direct call here performs no density step.
 * It re-enters when the caller already holds it, as the simctl fallback does, and an already-aborted
 * request does not reject that re-entry at the lock boundary — see `withSimulatorStatusBarHeld`. The
 * runner command keeps the request's signal.
 */
export async function captureScreenshotViaRunner(
  device: DeviceInfo,
  outPath: string,
  appBundleId: string | undefined,
  requestedFullscreen: boolean | undefined,
  runnerOptions: AppleRunnerCommandOptions | undefined,
  env: Readonly<EnvMap>,
): Promise<RunnerScreenCaptureMetadata | undefined> {
  const fullscreen =
    requestedFullscreen ??
    (capturesThroughSimulatorStatusBar(device) &&
    resolveAppleToolProvider().simulatorScreenshotBackend === 'runner'
      ? true
      : undefined);
  if (!capturesThroughSimulatorStatusBar(device)) {
    return await captureRunnerScreenshot(
      device,
      outPath,
      appBundleId,
      fullscreen,
      runnerOptions,
      env,
    );
  }
  return await withSimulatorStatusBarHeld(
    device,
    async () =>
      await captureRunnerScreenshot(device, outPath, appBundleId, fullscreen, runnerOptions, env),
    runnerOptions?.signal,
  );
}

async function captureRunnerScreenshot(
  device: DeviceInfo,
  outPath: string,
  appBundleId: string | undefined,
  fullscreen: boolean | undefined,
  runnerOptions: AppleRunnerCommandOptions | undefined,
  env: Readonly<EnvMap>,
): Promise<RunnerScreenCaptureMetadata | undefined> {
  if (capturesThroughPhysicalDeviceControl(device)) {
    await resolveIosPhysicalDeviceControl(device).captureScreenshot(device, outPath, {
      appBundleId,
      fullscreen,
      runnerOptions,
      preferRunner: true,
      runRunnerCommand: runAppleRunnerCommand,
      env,
    });
    return undefined;
  }

  const result = await runAppleRunnerCommand(
    device,
    {
      command: 'screenshot',
      appBundleId,
      fullscreen,
      inlineScreenshot: false,
    },
    runnerOptions,
  );
  const remoteFileName = result['message'] as string;
  if (!remoteFileName) {
    throw new AppError(
      'COMMAND_FAILED',
      'Failed to capture iOS screenshot: runner returned no file path',
    );
  }

  const metadata = readRunnerScreenCaptureMetadata(result);
  if (isMacOs(device)) {
    await copyHostFile(remoteFileName, outPath);
    return metadata;
  }

  if (device.kind === 'simulator') {
    await copyRunnerScreenshotFromSimulator(
      device,
      remoteFileName,
      outPath,
      env,
      runnerOptions?.signal,
    );
    return metadata;
  }
  throw new AppError('COMMAND_FAILED', 'Unsupported Apple screenshot target');
}

async function copyRunnerScreenshotFromSimulator(
  device: DeviceInfo,
  remoteFileName: string,
  outPath: string,
  env: Readonly<EnvMap>,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Deadline.fromTimeoutMs(IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS);
  let lastError = 'Unable to locate runner container for simulator screenshot';
  const cachedBundleId = iosSimulatorRunnerBundleCache.get(device.id);
  const bundleIds = resolveRunnerContainerBundleIds(env);
  if (cachedBundleId) bundleIds.unshift(cachedBundleId);
  for (const bundleId of new Set(bundleIds)) {
    for (const sourcePath of resolveRunnerScreenshotFilePaths(remoteFileName)) {
      try {
        await copySimulatorFileToHost({
          device,
          bundleId,
          containerType: 'data',
          signal,
          sourcePath,
          destinationPath: outPath,
          timeoutMs: resolveDeadlineTimeoutMs(
            deadline,
            IOS_RUNNER_SCREENSHOT_COPY_TIMEOUT_MS,
            'runner screenshot copy',
          ),
        });
        iosSimulatorRunnerBundleCache.set(device.id, bundleId);
        return;
      } catch (error) {
        signal?.throwIfAborted();
        if (
          error instanceof AppError &&
          error.details?.reason &&
          typeof error.details.hint === 'string' &&
          error.details.statusCode !== 404
        ) {
          throw error;
        }
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
  }
  iosSimulatorRunnerBundleCache.delete(device.id);
  throw new AppError('COMMAND_FAILED', `Failed to capture iOS screenshot: ${lastError}`);
}

export function resolveRunnerScreenshotFilePaths(remoteFileName: string): string[] {
  const rawPath = remoteFileName.trim();
  if (!rawPath) return [];
  const paths = new Set([rawPath]);
  const posixPath = rawPath.replaceAll('\\', '/');
  const tmpIndex = posixPath.lastIndexOf('/tmp/');
  if (tmpIndex >= 0) paths.add(posixPath.slice(tmpIndex + 1));
  paths.add(`tmp/${path.posix.basename(posixPath)}`);
  return [...paths];
}

function resolveDeadlineTimeoutMs(deadline: Deadline, timeoutMs: number, step: string): number {
  const remainingMs = deadline.remainingMs();
  if (remainingMs > 0) return remainingMs;
  throw new AppError('COMMAND_FAILED', `iOS ${step} timed out after ${timeoutMs}ms`, {
    timeoutMs,
    step,
  });
}

function emitScreenshotFallbackDiagnostic(
  device: DeviceInfo,
  from: 'simctl_screenshot',
  error: unknown,
): void {
  const errorMeta = extractAppleToolErrorMeta(error);
  emitDiagnostic({
    level: 'warn',
    phase: 'ios_screenshot_fallback',
    data: {
      platform: device.platform,
      deviceKind: device.kind,
      deviceId: device.id,
      from,
      to: 'runner',
      ...errorMeta,
    },
  });
}

/**
 * Whether a failed simulator capture may be retried, and, once its retries are spent, whether the
 * runner may take it over. Both answers come from typed evidence only: host-kit's own record that it
 * killed the command at its deadline, or the reason this module's simctl adapter stamped from the
 * tool's error protocol. The capture's wording and its argv spellings select nothing.
 */
export function shouldRetryIosSimulatorScreenshot(error: unknown): boolean {
  return (
    isCommandTimeoutError(error) ||
    (error instanceof AppError &&
      error.code === 'COMMAND_FAILED' &&
      error.details?.reason === SIMCTL_REASONS.screenshotTimeout.reason)
  );
}

function readSimulatorScreenshotFailureReason(error: unknown): string | undefined {
  const reason = error instanceof AppError ? error.details?.reason : undefined;
  return typeof reason === 'string' ? reason : undefined;
}

/**
 * Whether this simulator is turned off right now, read from the tool's own state listing under the
 * screenshot's own probe ceiling. Only the literal {@link SIMCTL_SHUTDOWN_STATE} authorizes a boot:
 * `Booted`, `Booting`, `Creating` and `Shutting Down` describe a simulator that is on its way, and a
 * listing that failed, omits the device, or reports no state proves nothing about it.
 *
 * A probe canceled with the request travels on: a request the caller gave up on stays terminal.
 * Every other probe failure answers `false`, so the capture's own error stays the reported failure.
 */
async function observesSimulatorShutdown(
  device: DeviceInfo,
  captureError: unknown,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  let state: string | null;
  try {
    state = await readSimulatorBootState(device, {
      signal,
      timeoutMs: IOS_SIMULATOR_SCREENSHOT_STATE_PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    if (isRequestCanceledError(error)) throw error;
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_screenshot_boot_state_probe_failed',
      data: {
        deviceId: device.id,
        recoveryAuthorized: false,
        ...extractAppleToolErrorMeta(error),
        probeFailureReason: readSimulatorScreenshotFailureReason(error),
      },
    });
    return false;
  }
  signal?.throwIfAborted();
  const recoveryAuthorized = state === SIMCTL_SHUTDOWN_STATE;
  emitDiagnostic({
    level: 'info',
    phase: 'ios_screenshot_skipped_boot_recovery',
    data: {
      deviceId: device.id,
      observedState: state,
      recoveryAuthorized,
      ...extractAppleToolErrorMeta(captureError),
      captureFailureReason: readSimulatorScreenshotFailureReason(captureError),
    },
  });
  return recoveryAuthorized;
}

async function normalizeIosSimulatorScreenshotDensity(
  device: DeviceInfo,
  outPath: string,
  pixelDensity: number | undefined,
  sourcePixelDensity?: number,
): Promise<void> {
  // Both the captured panel's `pointScale` and the runner's reported scale describe the image that
  // was actually taken. `SIMULATOR_MAINSCREEN_SCALE` describes one fixed panel, so on a foldable it
  // can disagree with the panel that was captured, and it is only ever consulted when nothing
  // measured the source — which a multi-panel capture and every runner capture do.
  const measuredSourcePixelDensity =
    sourcePixelDensity ?? (await readIosSimulatorMainScreenScale(device));
  const targetSize = computeDensityScaledScreenshotSize(
    await readPngSize(outPath),
    measuredSourcePixelDensity,
    pixelDensity,
  );
  if (targetSize) await resizePngFile(outPath, targetSize.width, targetSize.height);
}

async function readIosSimulatorMainScreenScale(device: DeviceInfo): Promise<number> {
  const cachedScale = iosSimulatorMainScreenScaleCache.get(device.id);
  if (cachedScale !== undefined) {
    return cachedScale;
  }
  const scaleResult = await runSimctlForDevice(
    device,
    ['getenv', device.id, 'SIMULATOR_MAINSCREEN_SCALE'],
    {
      timeoutMs: IOS_SIMULATOR_SCREENSHOT_SCALE_TIMEOUT_MS,
    },
  );
  const scale = Number(scaleResult.stdout.trim());
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new AppError(
      'COMMAND_FAILED',
      'Failed to read iOS simulator screenshot scale from SIMULATOR_MAINSCREEN_SCALE',
    );
  }
  iosSimulatorMainScreenScaleCache.set(device.id, scale);
  return scale;
}
