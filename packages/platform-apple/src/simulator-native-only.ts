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
  isHandheldAppleSimulator,
  resolveDeviceAppleOs,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { getAppleRunnerHostEnvironment } from './core/runner-owner-state.ts';
import { hasScopedAppleToolProvider } from './core/tool-provider.ts';
import { appleSimulatorOperationHost } from './runner-demand.ts';
import { isSimulatorTargetNotRunning } from './snapshot-target.ts';

const NATIVE_ONLY_ENV = 'AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY';

const NATIVE_ONLY_SIMULATOR_REASONS = {
  // The daemon runs with `AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY`, so it refused to build or start the
  // XCTest runner for an iPhone or iPad simulator. Nothing reached the device.
  runnerRefused: { reason: 'native_only_simulator_runner_refused' },
  // The daemon runs with `AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY` and the simulator accessibility
  // bridge could not serve this snapshot; `details.snapshotRefusal` says why.
  snapshotRefused: { reason: 'native_only_simulator_snapshot_refused' },
} as const satisfies ReasonTable<'apple runner'>;

const NATIVE_ONLY_HINT = `The daemon runs with ${NATIVE_ONLY_ENV}, which never starts the XCTest runner. Use a daemon with another --state-dir that starts without it.`;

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
function isNativeOnlyDaemon(): boolean {
  return isEnvTruthy(getAppleRunnerHostEnvironment()?.env[NATIVE_ONLY_ENV]);
}

/**
 * Whether this daemon drives `device` without XCTest: a local iPhone or iPad simulator under
 * `AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY`. A simulator that a provider serves keeps its provider's
 * runner.
 */
export function isNativeOnlyIosSimulator(device: DeviceInfo): boolean {
  return isHandheldAppleSimulator(device) && isNativeOnlyBridgeRequest();
}

/** The handheld simulator bridge can also run under a scoped provider on the same daemon. */
export function isNativeOnlyBridgeRequest(): boolean {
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

const PHONE_INPUT = new Set<RuntimeOperationName>([
  'tapPoint',
  'readTouchReceiver',
  'typeText',
  'fillPoint',
  'focusPoint',
  'keyboardPress',
  'keyboardDismiss',
  'keyboardEnter',
  'keyboardStatus',
  'back',
  'readAlert',
  'awaitAlert',
  'acceptAlert',
  'dismissAlert',
  'scrollDirection',
  'gestureViewport',
  'performMultiTouchGesturePlan',
  'performGesturePlan',
  'performDirectionalFlingPlan',
  'performTargetAuthoredDrag',
]);

export function supportsNativeInput(device: DeviceInfo): boolean {
  return isNativeOnlyIosSimulator(device) && resolveDeviceAppleOs(device) === 'ios';
}

/** Refuses at admission every operation that only the runner serves. */
export function applyNativeOnlyOperationFacts<T extends Record<string, RuntimeOperationFact>>(
  device: DeviceInfo,
  operations: T,
): T {
  if (!isNativeOnlyIosSimulator(device)) return operations;
  const nativeInput = supportsNativeInput(device);
  return Object.fromEntries(
    Object.entries(operations).map(([operation, fact]) => {
      if (nativeInput && operation === 'performGesturePlan' && fact.available) {
        return [
          operation,
          { ...fact, subjects: { left: fact, right: fact }, unlisted: RUNNER_OPERATION_REFUSED },
        ];
      }
      return [
        operation,
        fact.available &&
        appleSimulatorOperationHost(operation as RuntimeOperationName) === 'runner' &&
        !(nativeInput && PHONE_INPUT.has(operation as RuntimeOperationName))
          ? RUNNER_OPERATION_REFUSED
          : fact,
      ];
    }),
  ) as T;
}

// This route leaves the bridge available after a timeout or target replacement.
const TRANSIENT_READ_FAILURES = new Set([
  'target-process-changed',
  'bridge-request-deadline',
  'automation-mode-unavailable',
]);

/** The answer for a snapshot the bridge cannot serve, in place of the XCTest fallback. */
export function nativeOnlySnapshotRefusal(cause: SnapshotFallbackCause): AppError {
  const notRunning = isSimulatorTargetNotRunning(cause.error);
  const retriable =
    notRunning || cause.retriable === true || TRANSIENT_READ_FAILURES.has(cause.code);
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
          ? 'Retry the snapshot after the app is visible and responsive.'
          : NATIVE_ONLY_HINT,
    },
    cause.error,
  );
}
