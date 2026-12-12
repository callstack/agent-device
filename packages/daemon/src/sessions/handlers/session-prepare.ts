import { withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import { getRequestSignal } from '@agent-device/host-kit/request';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import type { DaemonPlatformServices } from '../../core/platform-services.ts';
import { prepareAppleRunnerRuntimeUse } from '@agent-device/contracts/application-lifecycle-runtime-plan';
import type {
  CommandFlags,
  PrepareCommandResult,
  PrepareIosRunnerTiming,
} from '@agent-device/contracts/command';
import type { BoundDeviceRuntime } from '@agent-device/contracts/platform-runtime';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { PREPARE_STARTUP_BUDGET_MS } from '@agent-device/command-registry/timeout-policy';
import { publicPlatformString, type DeviceInfo } from '@agent-device/kernel/device';
import type { ReasonTable } from '@agent-device/kernel/errors';
import { resolveRunnerLogicalLeaseContext } from '../../core/lease-context.ts';
import { hasExplicitDeviceSelector } from '../../core/device/device-selector-intent.ts';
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

const PREPARE_HANDLER_REASONS = {
  // `prepare --build-only` was asked for alongside a device it would not build for: a session is
  // active, a device was named, or `--platform` asks for a platform whose cache this route does not
  // build. Recovery: drop `--build-only` to prepare that device, or drop the device input to build
  // the iOS simulator cache.
  buildOnlyConflictsWithDevice: {
    reason: 'prepare_build_only_conflicts_with_device',
    commands: ['prepare'],
  },
} as const satisfies ReasonTable<'prepare'>;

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
  // `--build-only` is the cache-only leg: it resolves no device, admits no device runtime, and claims
  // no device, so it runs ahead of every device demand below. It builds the iOS simulator cache and
  // nothing else, so anything else in scope is a conflict rather than a silently ignored request.
  if (flags.prepareBuildOnly === true) {
    const conflict = prepareBuildOnlyConflict(session?.name, flags);
    if (conflict) return conflict;
    return await prepareRunnerCacheWithoutDevice(req, params.platformServices, logPath);
  }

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

/**
 * The refusal for `prepare ios-runner --build-only` when the request also names something this leg
 * cannot build a cache for, or `null` when the request really does name no device.
 *
 * `--platform ios` and `--target mobile` are accepted because they restate the one cache this route
 * builds rather than naming another target: `prepare`'s documented usage carries `--platform`, so a
 * lane that passes it must still get its build. Every other device input names a device whose runner
 * a device prepare would service, and this leg deliberately has no device to service, so it refuses
 * rather than silently doing something else than asked.
 */
function prepareBuildOnlyConflict(
  sessionName: string | undefined,
  flags: CommandFlags,
): DaemonResponse | null {
  if (sessionName !== undefined) {
    return buildOnlyConflictResponse(`session "${sessionName}" is active`);
  }
  if (hasExplicitDeviceSelector(flags)) {
    return buildOnlyConflictResponse('a device was named');
  }
  if (flags.target !== undefined && flags.target !== 'mobile') {
    return buildOnlyConflictResponse(`--target ${flags.target}`);
  }
  const platform = flags.platform;
  if (platform !== undefined && platform !== 'apple' && platform !== 'ios') {
    return buildOnlyConflictResponse(`--platform ${platform}`);
  }
  return null;
}

function buildOnlyConflictResponse(namesConflict: string): DaemonResponse {
  return errorResponse(
    'INVALID_ARGS',
    `prepare ios-runner --build-only builds the iOS simulator runner cache, which needs no device, but ${namesConflict}.`,
    { reason: PREPARE_HANDLER_REASONS.buildOnlyConflictsWithDevice.reason },
    {
      hint: 'Drop --build-only to prepare that device, or drop the device input to build the cache.',
    },
  );
}

/**
 * The cache-only leg of `prepare ios-runner --build-only`: one awaited build or reuse of the iOS
 * simulator runner cache, asked of the host through the neutral platform-services port (#5510).
 *
 * It binds no device runtime, so no owner's facts admit it and no device is claimed for it: the
 * cache identity is a host fact, and the certification the build leaves is the same one a simulator's
 * start requires before it trusts a cached tree. That is what makes this leg safe to run with an
 * empty device set — a cache it reports is certified is a cache a later start reuses rather than
 * rebuilds. `connectMs` and `healthCheckMs` are `0` because this leg starts no runner.
 */
async function prepareRunnerCacheWithoutDevice(
  req: DaemonRequest,
  platformServices: DaemonPlatformServices,
  logPath: string,
): Promise<DaemonResponse> {
  const startedAtMs = Date.now();
  const result = await platformServices.prepareAppleRunnerCacheWithoutDevice({
    timeoutMs: readPrepareIosRunnerTimeoutMs(req),
    signal: getRequestSignal(req.meta?.requestId),
    logPath,
    verbose: req.flags?.verbose,
  });
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  const { buildIdentity, ...cache } = result;
  const data: PrepareCommandResult = {
    action: 'ios-runner',
    platform: buildIdentity.platform,
    deviceId: buildIdentity.deviceId,
    deviceName: buildIdentity.deviceName,
    kind: buildIdentity.kind,
    durationMs,
    runner: {},
    ...cache,
    connectMs: 0,
    healthCheckMs: 0,
    buildOnly: true,
    timing: prepareIosRunnerTiming(durationMs, {
      buildMs: result.buildMs,
      connectMs: 0,
      healthCheckMs: 0,
    }),
    message: `Built or reused the Apple runner cache: ${result.cache}`,
  };
  return { ok: true, data };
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
  result: { buildMs?: number; connectMs: number; healthCheckMs: number },
): PrepareIosRunnerTiming {
  const buildMs = normalizeOptionalTimingMs(result.buildMs);
  const connectMs = normalizeTimingMs(result.connectMs);
  const healthCheckMs = normalizeTimingMs(result.healthCheckMs);
  const additiveParts = {
    ...(buildMs === undefined ? {} : { buildMs }),
    connectAfterBuildMs: Math.max(0, connectMs - (buildMs ?? 0)),
    healthCheckMs,
  };

  return {
    totalMs: durationMs,
    additiveParts,
    containment:
      buildMs === undefined ? { healthCheckMs: [] } : { connectMs: ['buildMs'], healthCheckMs: [] },
    note: PREPARE_IOS_RUNNER_TIMING_NOTE,
  };
}

function normalizeOptionalTimingMs(value: number | undefined): number | undefined {
  return value === undefined ? undefined : normalizeTimingMs(value);
}

function normalizeTimingMs(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}
