import type { PointerTrajectory, TapPointerId } from '@agent-device/contracts/gesture-plan-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { Rect } from '@agent-device/kernel/snapshot';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { attachAdbFailureHint } from './adb-failure.ts';
import {
  ANDROID_HELPER_DOUBLE_TAP_API_VERSION,
  androidHelperPlansDoubleTap,
} from './helper-artifacts.ts';
import { execFailureDetails } from '@agent-device/host-kit/command';
import { emitDiagnostic, withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';

import { runAdbShell, type AndroidAdbExecutor } from './adb-executor.ts';
import type { AndroidSnapshotHelperInstallCheck } from './snapshot-helper-install.ts';
import {
  findFinalHelperRecord,
  readInstrumentationResultNumber,
} from './instrumentation-helper.ts';
import {
  validateAndroidGestureViewport,
  type AndroidGestureViewportReading,
} from './gesture-viewport.ts';
import type { AndroidLoweredTouchPlan } from './touch-plan-lowering.ts';
import {
  bindAndroidHelperRoute,
  retireCanceledAndroidSnapshotHelperCommand,
} from './snapshot-helper-retirement.ts';
import {
  androidTouchInjectionRefusedError,
  discloseHelperTouchDispatch,
  readAndroidTouchInjectionRefusal,
  runAndroidSnapshotHelperSessionTouchCommand,
  type AndroidTouchHelperAction,
} from './snapshot-helper-session.ts';
import {
  acquireAndroidSnapshotHelperSession,
  getLiveAndroidSnapshotHelperSession,
  runAndroidHelperOneShot,
  runAndroidHelperOperation,
  requireHelperAdmission,
  type AndroidSnapshotHelperSession,
} from './snapshot-helper-session-lifecycle.ts';
import { buildAndroidSnapshotHelperCaptureOptions } from './snapshot-helper-capture.ts';
import { isAndroidSnapshotHelperSessionGenerationChanged } from './snapshot-helper-session-protocol.ts';
import {
  ANDROID_SNAPSHOT_HELPER_PROTOCOL,
  type AndroidHelperSessionOptions,
  type AndroidSnapshotHelperManifest,
} from './snapshot-helper-types.ts';

export const ANDROID_TOUCH_PLAN_PROTOCOL = 'android-touch-plan-v1';
/** The diagnostic phase of one gesture that the snapshot helper injects. */
export const ANDROID_TOUCH_HELPER_GESTURE_PHASE = 'android_touch_helper_gesture';
const HELPER_GESTURE_TIMEOUT_MS = 45_000;
const HELPER_GESTURE_TIMEOUT_OVERHEAD_MS = 15_000;
const HELPER_VIEWPORT_TIMEOUT_MS = 45_000;
/** Why a touch helper request refuses before it dispatches anything. */
const ANDROID_TOUCH_HELPER_REASONS = {
  // The selected helper artifact predates the `doubleTap` plan, so no tap was sent. Recovery: run a
  // release whose helper is API 3 or newer, or refresh the provider's supplied helper artifact.
  doubleTapUnsupported: {
    reason: 'android-double-tap-helper-unsupported',
    commands: ['press', 'click'],
  },
} as const satisfies ReasonTable<'press'>;
const HELPER_NO_FINAL_RESULT = 'ANDROID_TOUCH_HELPER_NO_FINAL_RESULT';
const HELPER_REPORTED_FAILURE = 'ANDROID_TOUCH_HELPER_REPORTED_FAILURE';

type AndroidPlannedPointerTrajectory = {
  pointerId: TapPointerId;
  samples: Array<{ offsetMs: number; x: number; y: number }>;
};

type AndroidTouchHelperGestureRequest = {
  kind: 'swipe' | 'transform' | 'tap';
  durationMs: number;
  pointers: AndroidPlannedPointerTrajectory[];
};

type AndroidTouchHelperDoubleTapRequest = { kind: 'doubleTap'; x: number; y: number };

export async function executeAndroidTouchHelperPlan(
  device: DeviceInfo,
  plan: AndroidLoweredTouchPlan,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return await executeAndroidTouchHelperRequest(
    device,
    normalizeAndroidTouchHelperGestureRequest(plan),
    signal,
  );
}

export async function executeAndroidTouchHelperDoubleTap(
  device: DeviceInfo,
  x: number,
  y: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return await executeAndroidTouchHelperRequest(device, { kind: 'doubleTap', x, y }, signal);
}

function androidDoubleTapUnsupported(
  device: DeviceInfo,
  manifest: AndroidSnapshotHelperManifest,
): AppError {
  return new AppError(
    'UNSUPPORTED_OPERATION',
    `The Android helper selected for ${device.name} cannot plan a double tap`,
    {
      reason: ANDROID_TOUCH_HELPER_REASONS.doubleTapUnsupported.reason,
      dispatched: 'no',
      helperVersion: manifest.version,
      helperApiVersion: manifest.helperApiVersion ?? null,
      requiredHelperApiVersion: ANDROID_HELPER_DOUBLE_TAP_API_VERSION,
      hint: 'The release ships the bundled helper; a provider-supplied snapshotHelperArtifact must be rebuilt for helper API 3 or newer to plan a double tap.',
    },
  );
}

async function prepareTouchHelper(device: DeviceInfo, signal?: AbortSignal) {
  const route = bindAndroidHelperRoute(device, signal);
  const { planAndroidAutomationHelper, androidAutomationHelperIdentity } =
    await import('./automation-helper-artifact.ts');
  requireHelperAdmission(route.deviceKey);
  const prepared = await planAndroidAutomationHelper(route, signal);
  signal?.throwIfAborted();
  return { ...prepared, identity: androidAutomationHelperIdentity(prepared.artifact) };
}

async function executeAndroidTouchHelperRequest(
  device: DeviceInfo,
  request: AndroidTouchHelperGestureRequest | AndroidTouchHelperDoubleTapRequest,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return await runAndroidHelperOperation(() => sendTouchRequest(device, request, signal));
}

async function sendTouchRequest(
  device: DeviceInfo,
  request: AndroidTouchHelperGestureRequest | AndroidTouchHelperDoubleTapRequest,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const prepared = await prepareTouchHelper(device, signal);
  if (request.kind === 'doubleTap' && !androidHelperPlansDoubleTap(prepared.artifact.manifest)) {
    throw androidDoubleTapUnsupported(device, prepared.artifact.manifest);
  }
  const timeoutMs = Math.max(
    HELPER_GESTURE_TIMEOUT_MS,
    ('durationMs' in request ? request.durationMs : 0) + HELPER_GESTURE_TIMEOUT_OVERHEAD_MS,
  );
  const payloadBase64 = Buffer.from(
    JSON.stringify({ protocol: ANDROID_TOUCH_PLAN_PROTOCOL, ...request }),
  ).toString('base64');
  const output = await withDiagnosticTimer(
    ANDROID_TOUCH_HELPER_GESTURE_PHASE,
    async () => {
      // A live snapshot session already owns UiAutomation; injecting through it avoids the
      // instrumentation stop/restart that previously taxed every gesture. Gesture session errors
      // are not retried one-shot: events may already be partially injected.
      const session = await getLiveAndroidSnapshotHelperSession(prepared.deviceKey);
      const sessionHeaders =
        session &&
        (await runAndroidSnapshotHelperSessionTouchCommand({
          deviceKey: prepared.deviceKey,
          session,
          action: 'gesture',
          helper: prepared.identity,
          payloadBase64,
          timeoutMs,
          signal,
        }));
      if (sessionHeaders) {
        return { ...readGestureResult(sessionHeaders), helperTransport: 'persistent-session' };
      }
      return {
        ...(await runOneShotTouchHelper({
          deviceKey: prepared.deviceKey,
          replacing: session,
          adb: prepared.adb,
          installCheck: prepared.installCheck,
          runner: prepared.artifact.manifest.instrumentationRunner,
          action: 'gesture',
          extraArgs: ['-e', 'payloadBase64', payloadBase64],
          timeoutMs,
          signal,
          retireCanceled: async (cause) =>
            await retireCanceledAndroidSnapshotHelperCommand({
              revision: prepared.installCheck.revision(),
              deviceKey: prepared.deviceKey,
              packageName: prepared.artifact.manifest.packageName,
              adb: prepared.adb,
              epoch: prepared.installCheck.epoch,
              cause,
            }),
          readResult: readGestureResult,
        })),
        helperTransport: 'instrumentation',
      };
    },
    {
      packageName: prepared.artifact.manifest.packageName,
      version: prepared.artifact.manifest.version,
    },
  );
  return {
    backend: 'android-helper',
    helperVersion: prepared.artifact.manifest.version,
    installReason: prepared.installCheck.firstReason(),
    ...output,
  };
}

export async function readAndroidTouchHelperViewportReading(
  device: DeviceInfo,
  helper: AndroidHelperSessionOptions = {},
): Promise<AndroidGestureViewportReading> {
  return await runAndroidHelperOperation(() => readViewport(device, helper));
}

async function readViewport(
  device: DeviceInfo,
  helper: AndroidHelperSessionOptions,
): Promise<AndroidGestureViewportReading> {
  const prepared = await prepareTouchHelper(device);
  // Without a live session both this read and the gesture that follows would each start their own
  // `am instrument`. The session outlives the command under this scope, so warming it here makes the
  // pair share one instrumentation; session teardown still owns the release.
  const warmed =
    helper.helperSessionScope === 'daemon-session'
      ? await acquireAndroidSnapshotHelperSession(
          buildAndroidSnapshotHelperCaptureOptions({
            adb: prepared.adb,
            adbProvider: prepared.adbProvider,
            artifact: prepared.artifact,
            deviceKey: prepared.deviceKey,
          }),
          prepared.installCheck,
        )
      : undefined;
  const session =
    warmed?.session ?? (await getLiveAndroidSnapshotHelperSession(prepared.deviceKey));
  try {
    const sessionHeaders =
      session &&
      (await runAndroidSnapshotHelperSessionTouchCommand({
        deviceKey: prepared.deviceKey,
        session,
        action: 'viewport',
        helper: prepared.identity,
        timeoutMs: HELPER_VIEWPORT_TIMEOUT_MS,
      }));
    if (sessionHeaders) return readViewportResult(sessionHeaders);
  } catch (error) {
    // Idempotent, so a one-shot run may answer in place of this session, not of a replacement.
    if (isAndroidSnapshotHelperSessionGenerationChanged(error)) throw error;
    emitDiagnostic({
      level: 'warn',
      phase: 'android_touch_helper_viewport_session_fallback',
      data: { reason: error instanceof Error ? error.message : String(error) },
    });
  }
  return await runOneShotTouchHelper({
    deviceKey: prepared.deviceKey,
    replacing: session,
    adb: prepared.adb,
    installCheck: prepared.installCheck,
    runner: prepared.artifact.manifest.instrumentationRunner,
    action: 'viewport',
    extraArgs: [],
    timeoutMs: HELPER_VIEWPORT_TIMEOUT_MS,
    readResult: readViewportResult,
  });
}

export function normalizeAndroidTouchHelperGestureRequest(
  plan: AndroidLoweredTouchPlan,
): AndroidTouchHelperGestureRequest {
  return {
    kind: plan.topology === 'single' ? 'swipe' : plan.intent === 'tap' ? 'tap' : 'transform',
    durationMs: plan.durationMs,
    pointers: plan.pointers.map(toAndroidPlannedPointerTrajectory),
  };
}

function toAndroidPlannedPointerTrajectory(
  pointer: PointerTrajectory<TapPointerId>,
): AndroidPlannedPointerTrajectory {
  return {
    pointerId: pointer.pointerId,
    samples: pointer.samples.map(({ offsetMs, point }) => ({
      offsetMs,
      x: point.x,
      y: point.y,
    })),
  };
}

type OneShotTouchHelperOptions<Result> = {
  deviceKey: string;
  replacing: AndroidSnapshotHelperSession | undefined;
  adb: AndroidAdbExecutor;
  installCheck: AndroidSnapshotHelperInstallCheck;
  runner: string;
  action: AndroidTouchHelperAction;
  extraArgs: string[];
  timeoutMs: number;
  readResult: (record: Record<string, string>) => Result;
  signal?: AbortSignal;
  retireCanceled?: (cause: unknown) => Promise<void>;
};

async function runOneShotTouchHelper<Result>(
  options: OneShotTouchHelperOptions<Result>,
): Promise<Result> {
  return await runAndroidHelperOneShot(
    {
      deviceKey: options.deviceKey,
      adb: options.adb,
      command: options.action,
      ...(options.replacing ? { replacing: options.replacing } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    async (checkAdmission) => {
      try {
        return await runOneShotTouchHelperOnRoute(options, checkAdmission);
      } catch (error) {
        const { nameAndroidUiAutomationHolder } = await import('./ui-automation-holder.ts');
        throw await nameAndroidUiAutomationHolder(options.adb, error, options.signal);
      }
    },
  );
}

async function runOneShotTouchHelperOnRoute<Result>(
  options: OneShotTouchHelperOptions<Result>,
  checkAdmission: () => void,
): Promise<Result> {
  const adb = await options.installCheck.forLaunch(options.adb, checkAdmission);
  const result = await runAdbShell(
    adb,
    ['am', 'instrument', '-w', '-e', 'mode', options.action, ...options.extraArgs, options.runner],
    { allowFailure: true, timeoutMs: options.timeoutMs, signal: options.signal },
  ).catch(async (error) => {
    if (!options.signal?.aborted) throw error;
    await options.retireCanceled?.(error);
    options.signal.throwIfAborted();
    throw error;
  });
  if (options.signal?.aborted) {
    await options.retireCanceled?.(options.signal.reason);
    options.signal.throwIfAborted();
  }
  let finalRecord: Record<string, string>;
  try {
    finalRecord = readAndroidTouchHelperFinalRecord(`${result.stdout}\n${result.stderr}`);
  } catch (error) {
    if (error instanceof AppError) {
      if (error.code === HELPER_REPORTED_FAILURE) {
        throw discloseHelperTouchDispatch(
          options.action,
          new AppError('COMMAND_FAILED', error.message, error.details, error),
        );
      }
      if (error.code !== HELPER_NO_FINAL_RESULT) throw error;
    }
    const unparsed = new AppError(
      'COMMAND_FAILED',
      result.exitCode === 0
        ? 'Android automation helper output could not be parsed'
        : 'Android automation helper failed before returning parseable output',
      execFailureDetails(result),
      error,
    );
    throw discloseHelperTouchDispatch(
      options.action,
      result.exitCode === 0 ? unparsed : attachAdbFailureHint(unparsed),
    );
  }
  if (result.exitCode !== 0) {
    throw discloseHelperTouchDispatch(
      options.action,
      attachAdbFailureHint(
        new AppError(
          'COMMAND_FAILED',
          'Android automation helper failed',
          execFailureDetails(result, { helper: finalRecord }),
        ),
      ),
    );
  }
  return options.readResult(finalRecord);
}

export function readAndroidTouchHelperFinalRecord(output: string): Record<string, string> {
  const finalResult = findFinalHelperRecord(output, ANDROID_SNAPSHOT_HELPER_PROTOCOL);
  if (!finalResult) {
    throw new AppError(
      HELPER_NO_FINAL_RESULT,
      'Android automation helper did not return a final result',
    );
  }
  if (finalResult.ok !== 'true') {
    const refusal = readAndroidTouchInjectionRefusal(finalResult);
    if (refusal) throw androidTouchInjectionRefusedError(refusal, finalResult);
    throw new AppError(
      HELPER_REPORTED_FAILURE,
      finalResult.message && finalResult.message !== 'null'
        ? finalResult.message
        : finalResult.errorType || 'Android automation helper returned an error',
      { errorType: finalResult.errorType, helper: finalResult },
    );
  }
  return finalResult;
}

function readGestureResult(record: Record<string, string>): Record<string, unknown> {
  return {
    helperKind: record.kind,
    helperApiVersion: record.helperApiVersion,
    injectedEvents: readInstrumentationResultNumber(record.injectedEvents),
    elapsedMs: readInstrumentationResultNumber(record.elapsedMs),
  };
}

function readViewportResult(record: Record<string, string>): AndroidGestureViewportReading {
  const x = readInstrumentationResultNumber(record.x);
  const y = readInstrumentationResultNumber(record.y);
  const width = readInstrumentationResultNumber(record.width);
  const height = readInstrumentationResultNumber(record.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    throw new AppError('COMMAND_FAILED', 'Android helper returned an invalid gesture viewport');
  }
  const keyboard = readKeyboardResult(record);
  return {
    viewport: validateAndroidGestureViewport({ x, y, width, height }),
    ...(keyboard ? { keyboard } : {}),
  };
}

/**
 * Absence of any keyboard key is the helper's way of saying no input method window is on screen.
 * The frame is not validated here: the shared clip rule fails open on one it cannot measure, and a
 * helper that cannot size the IME must not fail every scroll.
 */
function readKeyboardResult(record: Record<string, string>): Rect | undefined {
  const x = readInstrumentationResultNumber(record.keyboardX);
  const y = readInstrumentationResultNumber(record.keyboardY);
  const width = readInstrumentationResultNumber(record.keyboardWidth);
  const height = readInstrumentationResultNumber(record.keyboardHeight);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return undefined;
  }
  return { x, y, width, height };
}
