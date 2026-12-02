import { withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../core/platform-services.ts';
import { prepareAppleRunnerRuntimeUse } from '@agent-device/contracts/application-lifecycle-runtime-plan';
import type { BoundDeviceRuntime } from '@agent-device/contracts/platform-runtime';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { PREPARE_STARTUP_BUDGET_MS } from '@agent-device/command-registry/timeout-policy';
import { publicPlatformString, type DeviceInfo } from '@agent-device/kernel/device';
import { resolveRunnerLogicalLeaseContext } from '../../core/lease-context.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import { SessionStore } from '../../core/session-store.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import { admitRuntimeUse } from '../../core/runtime-admission.ts';
import {
  requireSessionOrExplicitSelector,
  resolveCommandDevice,
} from '../../resources/session-device-resolution.ts';
import { errorResponse } from '@agent-device/kernel/contracts';

const PREPARE_IOS_RUNNER_TIMING_NOTE =
  'Top-level prepare timing fields are diagnostic and may overlap; use timing.additiveParts for additive wall-clock phases.';

type PrepareRuntime = BoundDeviceRuntime<typeof prepareAppleRunnerRuntimeUse>;

// The sole facts admission and binding seam for `prepare`. The eager fact check never loads a
// backend implementation; only the selected owner is bound after its fact admits this operation.
async function admitPrepareRuntime(params: {
  device: DeviceInfo;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
}) {
  return await admitRuntimeUse({
    ...params,
    command: 'prepare',
    use: prepareAppleRunnerRuntimeUse,
  });
}

export async function handlePrepareCommand(params: {
  req: DaemonRequest;
  sessionName: string;
  logPath: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  platformServices: DaemonPlatformServices;
  bindDevice?: BindDeviceRuntime;
}): Promise<DaemonResponse> {
  const { req, sessionName, logPath, sessionStore } = params;
  const action = req.positionals?.[0] ?? '';
  if (action !== 'ios-runner') {
    return errorResponse('INVALID_ARGS', 'prepare requires a subcommand: ios-runner');
  }

  const session = sessionStore.get(sessionName);
  const flags = req.flags ?? {};
  const guard = requireSessionOrExplicitSelector(PUBLIC_COMMANDS.prepare, session, flags);
  if (guard) return guard;

  // Device selection is side-effect free enough for facts admission. The bound lifecycle owns
  // readiness, keeping provider-first facts as the sole support authority.
  const device = await withDiagnosticTimer(
    'prepare_resolve_device',
    () =>
      resolveCommandDevice({
        session,
        req,
        env: sessionStore.host.env,
        platformServices: params.platformServices,
      }),
    undefined,
    'start',
  );
  const admission = await withDiagnosticTimer(
    'prepare_admit_runtime',
    () =>
      admitPrepareRuntime({
        device,
        inspectFacts: params.inspectFacts,
        platformServices: params.platformServices,
        bindDevice: params.bindDevice,
      }),
    undefined,
    'start',
  );
  if (admission.type === 'response') return admission.response;

  const startedAtMs = Date.now();
  const result = await admission.runtime.operations.prepareAppleRunner({
    timeoutMs: readPrepareIosRunnerTimeoutMs(req),
    execution: {
      requestId: req.meta?.requestId,
      logPath,
      traceLogPath: session?.trace?.outPath,
      verbose: req.flags?.verbose,
      iosXctestrunFile: req.flags?.iosXctestrunFile,
      iosXctestDerivedDataPath: req.flags?.iosXctestDerivedDataPath,
      iosXctestEnvDir: req.flags?.iosXctestEnvDir,
      runnerLeaseContext: resolveRunnerLogicalLeaseContext(req),
    },
  });
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  return {
    ok: true,
    data: prepareIosRunnerResponseData(action, device, durationMs, result),
  };
}

function readPrepareIosRunnerTimeoutMs(req: DaemonRequest): number {
  const value = req.flags?.timeoutMs;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : PREPARE_STARTUP_BUDGET_MS;
}

function prepareIosRunnerResponseData(
  action: string,
  device: DeviceInfo,
  durationMs: number,
  result: Awaited<ReturnType<PrepareRuntime['operations']['prepareAppleRunner']>>,
): Record<string, unknown> {
  return {
    action,
    platform: publicPlatformString(device),
    deviceId: device.id,
    deviceName: device.name,
    kind: device.kind,
    durationMs,
    ...result,
    timing: prepareIosRunnerTiming(durationMs, result),
    message: `Prepared Apple runner: ${device.name}`,
  };
}

function prepareIosRunnerTiming(
  durationMs: number,
  result: Awaited<ReturnType<PrepareRuntime['operations']['prepareAppleRunner']>>,
): Record<string, unknown> {
  const bootMs = normalizeOptionalTimingMs(result.bootMs);
  const buildMs = normalizeOptionalTimingMs(result.buildMs);
  const connectMs = normalizeTimingMs(result.connectMs);
  const healthCheckMs = normalizeTimingMs(result.healthCheckMs);
  // Two shapes reach here. A prepare that found the target booted ran its build inside connect, the
  // shape this projection has always reported. A prepare that booted the target started its build
  // with that boot: the build then spans two phases, so it is reported as a diagnostic phase only,
  // and connect keeps its whole wait. The three remaining phases are strictly sequential, so they
  // stay additive.
  const buildOverlappedBoot = bootMs !== undefined && (buildMs ?? 0) > 0;

  return {
    totalMs: durationMs,
    additiveParts: {
      ...(bootMs === undefined ? {} : { bootMs }),
      ...(buildOverlappedBoot || buildMs === undefined ? {} : { buildMs }),
      connectAfterBuildMs: buildOverlappedBoot
        ? connectMs
        : Math.max(0, connectMs - (buildMs ?? 0)),
      healthCheckMs,
    },
    // The build sits inside connect only when nothing overlapped it with the boot. Claiming it
    // against `bootMs` too would report one build as wholly inside two phases.
    containment:
      buildMs === undefined || buildOverlappedBoot
        ? { healthCheckMs: [] }
        : { connectMs: ['buildMs'], healthCheckMs: [] },
    note: buildOverlappedBoot
      ? `${PREPARE_IOS_RUNNER_TIMING_NOTE} The runner artifact build overlapped the Simulator boot this prepare started, so buildMs is a diagnostic phase, not an additive one.`
      : PREPARE_IOS_RUNNER_TIMING_NOTE,
  };
}

function normalizeOptionalTimingMs(value: number | undefined): number | undefined {
  return value === undefined ? undefined : normalizeTimingMs(value);
}

function normalizeTimingMs(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}
