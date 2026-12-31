import { hasScopedAppleRunnerProvider } from '@agent-device/apple-runner';
import type { SnapshotFallbackCause } from '@agent-device/capture-kit/snapshot-router';
import {
  PLATFORM_RUNTIME_REASONS,
  unavailableFact,
  type RuntimeOperationFact,
} from '@agent-device/contracts/platform-runtime';
import type { RuntimeOperationName } from '@agent-device/contracts/runtime-operation-names';
import type { ScreenshotCaptureCapabilities } from '@agent-device/contracts/screenshot-runtime';
import { isEnvTruthy } from '@agent-device/host-kit/retry';
import {
  resolveDeviceAppleOs,
  isHandheldAppleSimulator,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { getAppleRunnerHostEnvironment } from './core/runner-owner-state.ts';
import { hasScopedAppleToolProvider } from './core/tool-provider.ts';
import { appleSimulatorOperationHost } from './runner-demand.ts';
import { isSimulatorTargetNotRunning } from './snapshot-target.ts';

const NATIVE_ONLY_ENV = 'AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY';

export const SPRINGBOARD_BUNDLE_ID = 'com.apple.springboard';

export const NATIVE_ONLY_SIMULATOR_REASONS = {
  // The daemon runs with `AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY`, so it refused to build or start the
  // XCTest runner for an iPhone or iPad simulator. Nothing reached the device.
  runnerRefused: { reason: 'native_only_simulator_runner_refused' },
  // The daemon runs with `AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY` and the simulator accessibility
  // bridge could not serve this snapshot; `details.snapshotRefusal` says why.
  snapshotRefused: { reason: 'native_only_simulator_snapshot_refused' },
} as const satisfies ReasonTable<'apple runner'>;

const NATIVE_ONLY_HINT = `The daemon runs with ${NATIVE_ONLY_ENV}, which never starts the XCTest runner. Use a daemon with another --state-dir that starts without it.`;

export const NATIVE_PHONE_INPUT = [
  'back',
  'home',
  'appSwitcher',
  'setOrientation',
  'keyboardStatus',
  'keyboardDismiss',
  'keyboardEnter',
  'keyboardPress',
  'readAlert',
  'awaitAlert',
  'acceptAlert',
  'dismissAlert',
  'typeText',
  'focusPoint',
  'fillPoint',
  'tapPoint',
  'longPressPoint',
  'querySelector',
  'scrollDirection',
  'gestureViewport',
  'performGesturePlan',
  'performDirectionalFlingPlan',
  'performTargetAuthoredDrag',
  'performMultiTouchGesturePlan',
] as const satisfies readonly RuntimeOperationName[];
const PHONE_INPUT: ReadonlySet<RuntimeOperationName> = new Set(NATIVE_PHONE_INPUT);

/**
 * Operations the demand table assigns to the runner that a local simulator serves without one:
 * `simctl recordVideo`, `xctrace` and host process reads, `simctl openurl`, and a text observation
 * that answers `found: false` with no live runner, so the caller reads the bridge tree. A native
 * route for another operation adds its name here.
 */
const NATIVELY_SERVED_RUNNER_OPERATIONS: ReadonlySet<RuntimeOperationName> = new Set([
  'writeClipboard',
  'captureSnapshotWithCustomActions',
  'findText',
  'triggerAppEvent',
  'perfFrames',
  'perfMemorySample',
  'perfMemorySnapshot',
  'perfNativeCaptureStart',
  'perfNativeCaptureReattach',
  'perfNativeCaptureCleanup',
  'perfProfileReport',
  'screenRecordingStart',
  'screenRecordingReattach',
  'screenRecordingCleanup',
]);

/** Screenshots come from the framebuffer reader or `simctl`; `--capture-backend runner` is refused. */
export const NATIVE_ONLY_SCREENSHOT_BACKENDS = Object.freeze({
  captureBackends: [],
  captureBackendRefusal: NATIVE_ONLY_HINT,
}) satisfies Pick<ScreenshotCaptureCapabilities, 'captureBackends' | 'captureBackendRefusal'>;

const RUNNER_OPERATION_REFUSED = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
  `This command needs the XCTest runner. ${NATIVE_ONLY_HINT}`,
);

/** The daemon's own setting, read from the host environment that its composition bound. */
export function isNativeOnlyDaemon(): boolean {
  return isEnvTruthy(getAppleRunnerHostEnvironment()?.env[NATIVE_ONLY_ENV]);
}

/**
 * Whether this daemon drives `device` without XCTest: a local iPhone or iPad simulator under
 * `AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY`. A simulator that a provider serves keeps its provider's
 * runner.
 */
export function isNativeOnlyIosSimulator(device: DeviceInfo): boolean {
  return isHandheldAppleSimulator(device) && usesLocalNativeSimulatorBackend();
}

export function usesLocalNativeSimulatorBackend(): boolean {
  return isNativeOnlyDaemon() && !hasScopedAppleRunnerProvider() && !hasScopedAppleToolProvider();
}

/**
 * The last check before this host builds, adopts or starts a runner. It ignores provider scopes: a
 * provider's runner never reaches a local start, so one that does is a routing error.
 */
export function assertLocalRunnerPermitted(device: DeviceInfo): void {
  if (!isHandheldAppleSimulator(device) || !isNativeOnlyDaemon()) return;
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    'The XCTest runner is disabled for iOS simulators in this daemon.',
    {
      reason: NATIVE_ONLY_SIMULATOR_REASONS.runnerRefused.reason,
      dispatched: 'no',
      hint: NATIVE_ONLY_HINT,
    },
  );
}

/** Refuses at admission every operation that only the runner serves. */
export function applyNativeOnlyOperationFacts<T extends Record<string, RuntimeOperationFact>>(
  device: DeviceInfo,
  operations: T,
): T {
  if (!isNativeOnlyIosSimulator(device)) return operations;
  return Object.fromEntries(
    Object.entries(operations).map(([operation, fact]) => [
      operation,
      fact.available && needsRunner(device, operation as RuntimeOperationName)
        ? RUNNER_OPERATION_REFUSED
        : fact,
    ]),
  ) as T;
}

/** Drops the bound operations that {@link applyNativeOnlyOperationFacts} refused. */
export function bindNativeOnlyOperations<T extends object>(device: DeviceInfo, operations: T): T {
  if (!isNativeOnlyIosSimulator(device)) return operations;
  return Object.fromEntries(
    Object.entries(operations).filter(
      ([operation]) => !needsRunner(device, operation as RuntimeOperationName),
    ),
  ) as T;
}

function needsRunner(device: DeviceInfo, operation: RuntimeOperationName): boolean {
  // Portrait dimensions do not distinguish upside-down iPad coordinates.
  if (PHONE_INPUT.has(operation)) return resolveDeviceAppleOs(device) !== 'ios';
  return (
    appleSimulatorOperationHost(operation) === 'runner' &&
    !NATIVELY_SERVED_RUNNER_OPERATIONS.has(operation)
  );
}

/** The answer for a snapshot the bridge cannot serve, in place of the XCTest fallback. */
export function nativeOnlySnapshotRefusal(cause: SnapshotFallbackCause): AppError {
  if (cause.code === 'springboard-surface') {
    return new AppError('COMMAND_FAILED', 'This capture cannot verify a Home screen press.', {
      reason: NATIVE_ONLY_SIMULATOR_REASONS.snapshotRefused.reason,
      snapshotRefusal: cause.code,
      dispatched: 'no',
      hint: 'Use a selector on a visible Home icon. To interact with an app, open it first.',
    });
  }
  const notRunning = isSimulatorTargetNotRunning(cause.error);
  // During presentation the host can expose the remote scene before its AX tree.
  // A budgeted wait can observe again. Never issue refs from the incomplete tree.
  const retriable =
    notRunning || cause.retriable === true || cause.code === 'remote-content-boundary';
  return new AppError(
    'COMMAND_FAILED',
    notRunning
      ? 'The session app is not running, so it has no snapshot.'
      : `The simulator accessibility bridge could not serve this snapshot (${cause.code}).`,
    {
      reason: NATIVE_ONLY_SIMULATOR_REASONS.snapshotRefused.reason,
      snapshotRefusal: notRunning ? 'app-not-running' : cause.code,
      ...(retriable ? { retriable: true } : {}),
      hint: notRunning
        ? 'Run open for the app, then retry the snapshot.'
        : retriable
          ? 'The screen was changing or covered. Retry the snapshot.'
          : NATIVE_ONLY_HINT,
    },
    cause.error,
  );
}
