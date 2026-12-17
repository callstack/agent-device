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
import { SessionStore, type StoredRuntimeHints } from '../../../core/session-store.ts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import {
  hasRuntimeTransportHints,
  requiresRuntimeHintsClear,
  runtimeHintsClearInput,
  RUNTIME_HINTS_REASONS,
  storedRuntimeHintsForApp,
  tryResolveOpenRuntimeHints,
} from '../../session-runtime.ts';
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

export type ResolvedOpenRuntimeHintPlan = Readonly<{
  runtime: SessionRuntimeHints | undefined;
  /** The stored hints this open found, with the app they are bound to. */
  previous: StoredRuntimeHints | undefined;
  replacedStoredRuntime: boolean;
  // Admission may require an apply or clear operation that the open then skips because of the
  // app the hints are bound to: the target app is resolved only after admission.
  applyRuntimeHints: boolean;
  clearInput?: RuntimeHintsApplicationInput;
}>;

export type OpenRuntimeHintPlanResult =
  | Readonly<{ type: 'response'; response: DaemonResponse }>
  | Readonly<{ type: 'plan'; plan: ResolvedOpenRuntimeHintPlan }>;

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

/**
 * Resolves daemon-owned runtime-hint policy before facts admission. It performs only request and
 * session-state reads so the selected lifecycle use can require exactly the native operations
 * this open will invoke.
 */
export function resolveOpenRuntimeHintPlan(params: {
  req: DaemonRequest;
  sessionStore: SessionStore;
  sessionName: string;
  device: DeviceInfo;
  existingSession?: SessionState;
}): OpenRuntimeHintPlanResult {
  const runtimeResult = tryResolveOpenRuntimeHints(params);
  if (!runtimeResult.ok) return { type: 'response', response: runtimeResult };
  const { runtime, previous, replacedStoredRuntime } = runtimeResult.data;
  const applyRuntimeHints = hasRuntimeTransportHints(runtime);
  // A replacement transport can only displace hints previously applied to a known app.
  const input = runtimeHintsClearInput(
    previous,
    applyRuntimeHints ? undefined : params.existingSession?.appBundleId,
  );
  return {
    type: 'plan',
    plan: {
      ...runtimeResult.data,
      applyRuntimeHints,
      clearInput: replacedStoredRuntime && requiresRuntimeHintsClear(input) ? input : undefined,
    },
  };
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

  return {
    appBundleId,
    appName,
    startMetroForward: prepared?.startMetroForward,
    storedOptOut: existingSession && runtimeHintPlan.previous?.metroReverse === false,
    runtimeHints: runtimeHintPlan.replacedStoredRuntime
      ? runtimeHintPlan.runtime
      : storedRuntimeHintsForApp(
          runtimeHintPlan.runtime,
          runtimeHintPlan.previous?.appId,
          appBundleId,
        ),
    replacedRuntimeHints,
    bootPerformance: reportedBootPerformance,
  };
}
