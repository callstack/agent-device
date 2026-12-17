import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import type {
  ApplicationLifecycleRuntimeOperations,
  RuntimeHintsApplicationInput,
  StartMetroForward,
} from '@agent-device/contracts/application-lifecycle-runtime';
import type { DeviceBootPerformance } from '@agent-device/contracts/device-boot';
import { openApplicationRuntimeUse } from '@agent-device/contracts/application-lifecycle-runtime-plan';
import type { BoundDeviceRuntime } from '@agent-device/contracts/platform-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionRuntimeHints, SessionState } from '../../../core/session-state.ts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import { RUNTIME_HINTS_REASONS, type ResolvedOpenRuntimeHintPlan } from '../../session-runtime.ts';
import { AppError } from '@agent-device/kernel/errors';
import type { SessionSurface } from '@agent-device/contracts/session';
import { resolveRunnerLogicalLeaseContext } from '../../../core/lease-context.ts';
import { errorResponse } from '@agent-device/kernel/contracts';

export type OpenCommandDetails = {
  startMetroForward?: StartMetroForward;
  appBundleId?: string;
  appName?: string;
  runtimeHints: SessionRuntimeHints | undefined;
  storedOptOut?: boolean;
  replacedRuntimeHints?: ReplacedRuntimeHints;
  /** #4791: what the platform's own boot step reported about the call this open made. */
  bootPerformance?: DeviceBootPerformance;
};

/**
 * Applied hints that this open replaces with new transport hints, paired with the admitted clear.
 * The open clears them after its launch succeeds, unless it binds the new hints to the same app.
 */
export type ReplacedRuntimeHints = Readonly<{
  input: RuntimeHintsApplicationInput;
  clear: ClearRuntimeHints;
}>;

export type OpenApplicationRuntime = BoundDeviceRuntime<typeof openApplicationRuntimeUse> & {
  readonly operations: Partial<
    Pick<ApplicationLifecycleRuntimeOperations, 'applyRuntimeHints' | 'clearRuntimeHints'>
  >;
};
type ClearRuntimeHints = ApplicationLifecycleRuntimeOperations['clearRuntimeHints'];

export function invalidOpenArgs(message: string): DaemonResponse {
  return errorResponse('INVALID_ARGS', message);
}

export function resolveOpenSurfaceResponse(
  platformServices: DaemonPlatformServices,
  device: DeviceInfo,
  surfaceFlag: string | undefined,
  openTarget: string | undefined,
  existingSurface?: SessionSurface,
): SessionSurface | DaemonResponse {
  try {
    return platformServices.resolveRequestedOpenSurface({
      device,
      surfaceFlag,
      openTarget,
      existingSurface,
    });
  } catch (error) {
    return errorResponse(
      error instanceof AppError ? error.code : 'INVALID_ARGS',
      String((error as Error).message),
      error instanceof AppError ? error.details : undefined,
    );
  }
}

export async function validateResolvedOpenRequest(params: {
  shouldRelaunch: boolean;
  openTarget: string | undefined;
  surface: SessionSurface;
  device: DeviceInfo;
  platformServices: DaemonPlatformServices;
}): Promise<DaemonResponse | null> {
  const { shouldRelaunch, openTarget, surface, device, platformServices } = params;
  if (!shouldRelaunch) return null;
  const message = await platformServices.validateOpenRelaunchTarget({
    target: openTarget,
    platform: device.platform,
    surface,
  });
  return message ? invalidOpenArgs(message) : null;
}

export async function validatePreResolvedOpenRequest(params: {
  shouldRelaunch: boolean;
  openTarget: string | undefined;
  platform: DeviceInfo['platform'] | undefined;
  platformServices: DaemonPlatformServices;
}): Promise<DaemonResponse | null> {
  const { shouldRelaunch, openTarget, platform, platformServices } = params;
  if (!shouldRelaunch) return null;
  const message = await platformServices.validateOpenRelaunchTarget({
    target: openTarget,
    platform,
  });
  return message ? invalidOpenArgs(message) : null;
}

export async function prepareOpenCommandDetails(params: {
  req: DaemonRequest;
  startupDeadlineAtMs: number | undefined;
  logPath: string;
  surface: SessionSurface;
  openTarget: string | undefined;
  existingSession?: SessionState;
  runtime: OpenApplicationRuntime;
  runtimeHintPlan: ResolvedOpenRuntimeHintPlan;
}): Promise<OpenCommandDetails> {
  const { req, logPath, surface, openTarget, existingSession, runtime, runtimeHintPlan } = params;
  let reportedBootPerformance: DeviceBootPerformance | undefined;
  const prepared = await runtime.operations.prepareApplicationOpen({
    target: openTarget,
    currentAppBundleId: existingSession?.appBundleId,
    hasExistingSession: existingSession !== undefined,
    surface,
    prewarmRunnerOnColdBoot:
      surface === 'app' && Boolean(openTarget) && !isDeepLinkTarget(openTarget ?? ''),
    // #4791: this is the call that can boot the device for this open, so it is the call that has to
    // say whether it did. Everything downstream takes boot ownership from this answer alone.
    onBootPerformance: (performance) => {
      reportedBootPerformance = performance;
    },
    execution: {
      startupDeadlineAtMs: params.startupDeadlineAtMs,
      requestId: req.meta?.requestId,
      logPath,
      traceLogPath: existingSession?.trace?.outPath,
      verbose: req.flags?.verbose,
      iosXctestrunFile: req.flags?.iosXctestrunFile,
      iosXctestDerivedDataPath: req.flags?.iosXctestDerivedDataPath,
      iosXctestEnvDir: req.flags?.iosXctestEnvDir,
      runnerLeaseContext: resolveRunnerLogicalLeaseContext(req),
    },
  });
  const { appBundleId, appName } = await runtime.operations.resolveOpenTarget({
    target: openTarget,
    currentAppBundleId: existingSession?.appBundleId,
    surface,
  });
  const { clearInput } = runtimeHintPlan;
  let replacedRuntimeHints: ReplacedRuntimeHints | undefined;
  if (clearInput) {
    const { clearRuntimeHints } = runtime.operations;
    if (!clearRuntimeHints) {
      // prepareApplicationOpen above may already have booted the device — a device-reaching
      // step of this operation — so the disclosure is 'unknown', not 'no' ('no' holds only
      // while no step was dispatched).
      throw new AppError(
        'COMMAND_FAILED',
        'Runtime hint clear operation was not admitted for this open.',
        {
          reason: RUNTIME_HINTS_REASONS.operationMissing.reason,
          dispatched: 'unknown',
        },
      );
    }
    if (runtimeHintPlan.applyRuntimeHints)
      replacedRuntimeHints = { input: clearInput, clear: clearRuntimeHints };
    else await clearRuntimeHints(clearInput);
  }

  const { previous, replacedStoredRuntime } = runtimeHintPlan;
  const applies =
    replacedStoredRuntime || previous?.appId === undefined || previous.appId === appBundleId;
  return {
    appBundleId,
    appName,
    startMetroForward: prepared?.startMetroForward,
    storedOptOut: existingSession && previous?.metroReverse === false,
    runtimeHints: applies ? runtimeHintPlan.runtime : undefined,
    replacedRuntimeHints,
    bootPerformance: reportedBootPerformance,
  };
}
