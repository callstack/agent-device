import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import path from 'node:path';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { isIosFamily, publicPlatformString, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { emitRequestProgress } from '@agent-device/host-kit/request';
import { isActiveProviderDevice } from '../../core/provider-device-admission.ts';
import { RUNTIME_GATEWAY_REASONS } from '../../core/runtime-admission.ts';
import { shouldPropagateDeviceInventoryProbeError } from '@agent-device/device-selection/device-inventory-context';
import { readVersion } from '@agent-device/host-kit/version';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import type { SessionState } from '../../core/session-state.ts';
import type { AuthorizedSession, SessionStore } from '../../core/session-store.ts';
import { appendAppChecks, type DoctorAppInventory } from './session-doctor-app.ts';
import {
  appendDeviceInventoryCheck,
  createDoctorLocalInventory,
  isDoctorInventoryDeadlineError,
  type DoctorDeviceInventory,
  resolveDoctorDeviceForAppCheck,
} from './session-doctor-device.ts';
import { probeMetro } from './session-doctor-metro.ts';
import {
  readDoctorOptions,
  remoteConnectionChecks,
  sessionChecks,
} from './session-doctor-options.ts';
import { agentDeviceCheck, probeFirstPathInstall } from './session-doctor-version-drift.ts';
import {
  appendDoctorCheck,
  appendDoctorChecks,
  doctorSummary,
  sortChecks,
  summarizeDoctorStatus,
} from './session-doctor-output.ts';
import type { DoctorOptions } from './session-doctor-types.ts';
import { createDoctorDeadline } from './session-doctor-deadline.ts';
import { createPlatformRequestScope } from '../../core/platform-request-scope.ts';
import type { DoctorCheck, DoctorCommandResult } from '@agent-device/contracts/observability';
import type {
  HostDiagnostics,
  HostDiagnosticsContext,
} from '@agent-device/contracts/host-diagnostics';
import { resolveDeviceReadinessInput } from '../../core/device-readiness-input.ts';
import type { InstalledAppInfo } from '@agent-device/contracts/app-inventory-runtime';
import type { BoundDeviceRuntime } from '@agent-device/contracts/platform-runtime';
import { appsRuntimeUse } from '@agent-device/contracts/platform-runtime-operations';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import { ensureAppsRuntimeReady, listAppsFromRuntime } from '../../execution/apps-runtime.ts';

export async function handleDoctorCommand(params: {
  host: HostEnvironment;
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  /** Opaque provider-scope transport override; the android family narrows it back. */
  androidAdbExecutor?: unknown;
  hostDiagnostics?: HostDiagnostics;
  doctorSession?: AuthorizedSession;
  inspectFacts?: InspectDeviceRuntimeFacts;
  bindDevice?: BindDeviceRuntime;
}): Promise<DaemonResponse | null> {
  const { req, sessionName, sessionStore, androidAdbExecutor, inspectFacts, bindDevice } = params;
  if (req.command !== PUBLIC_COMMANDS.doctor) return null;
  const hostDiagnostics = requireHostDiagnostics(params.hostDiagnostics);

  const session = params.doctorSession?.current()?.session;
  const options = readDoctorOptions(req, session);
  const stateDir = resolveDoctorStateDir(sessionStore, sessionName);
  const checks: DoctorCheck[] = [];
  // Remote doctor keeps its connection-setup-only scope: only a local daemon
  // probes the local PATH.
  const pathInstall = options.remote ? null : await probeFirstPathInstall(params.host.env);
  appendDoctorChecks(
    checks,
    agentDeviceCheck(readVersion(), stateDir, pathInstall),
    ...remoteConnectionChecks(req, { required: options.remote }),
    ...sessionChecks(req, sessionStore, sessionName, session, { remote: options.remote }),
  );

  if (options.remote) {
    return doctorResponse(checks, options);
  }

  const deadline = createDoctorDeadline(req.meta?.requestId);
  const localInventory = createDoctorLocalInventory(deadline);
  const context = hostDiagnosticsContext(options, stateDir, androidAdbExecutor, localInventory);
  const inventory = await appendDeviceInventoryCheck(
    checks,
    req,
    session,
    params.host.env,
    deadline,
  );
  let appCheckDevice = session?.device;
  // doctorResponse copies `checks`, so a step still running after the deadline cannot change the
  // answer. Each step below starts only while the deadline has time left.
  const answer = () => {
    localInventory.appendLateWarnings(checks);
    return doctorResponse(checks, options, {
      device: appCheckDevice,
      includeMetro: true,
      inventory,
    });
  };
  const toolchain = await deadline.within(
    async () =>
      await hostDiagnostics.toolchainCheck(
        session?.device.platform ?? inventory?.platform,
        context,
      ),
  );
  if (toolchain.kind === 'deadline') return answer();
  if (toolchain.value) appendDoctorCheck(checks, toolchain.value);
  appCheckDevice ??= resolveDoctorDeviceForAppCheck(checks, inventory, options.targetApp);
  const local = await deadline.within(
    async (signal) =>
      await appendLocalDoctorChecks({
        signal,
        checks,
        context,
        hostDiagnostics,
        device: appCheckDevice,
        options,
        session,
        inspectFacts,
        bindDevice,
        req,
        env: params.host.env,
      }),
  );
  if (local.kind === 'deadline') return answer();
  const warmupDevice = session?.device ?? resolveHostWarmupDevice(inventory, appCheckDevice);
  if (warmupDevice) {
    const warmup = await deadline.within(
      async () => await hostDiagnostics.warmupCheck(warmupDevice, context),
    );
    if (warmup.kind === 'settled' && warmup.value) appendDoctorCheck(checks, warmup.value);
  }
  return answer();
}

function requireHostDiagnostics(value: HostDiagnostics | undefined): HostDiagnostics {
  if (!value) {
    throw new AppError('COMMAND_FAILED', 'Host diagnostics gateway is not configured', {
      reason: RUNTIME_GATEWAY_REASONS.missing.reason,
    });
  }
  return value;
}

function hostDiagnosticsContext(
  options: DoctorOptions,
  stateDir: string,
  androidAdbExecutor: unknown,
  localInventory: ReturnType<typeof createDoctorLocalInventory>,
): HostDiagnosticsContext {
  return Object.freeze({
    stateDir,
    metroPort: options.metroPort,
    shouldProbeMetro: options.shouldProbeMetro,
    isProviderDevice: (device: DeviceInfo) => isActiveProviderDevice(device),
    emitProgress: (message: string) =>
      emitRequestProgress({ type: 'command', status: 'progress', message }),
    listLocalDeviceInventory: localInventory.list,
    shouldPropagateInventoryProbeError: (error: unknown) =>
      isDoctorInventoryDeadlineError(error) || shouldPropagateDeviceInventoryProbeError(error),
    transportOverrides: Object.freeze({ androidAdb: androidAdbExecutor }),
  });
}

// Doctor doubles as the fresh-machine warmup: when an iOS simulator is in
// scope and the runner artifact is not built yet, kick the build in the
// background so the first `open` skips the ~10s xcodebuild build. The check
// line makes the warmup visible either way. Any simulator record works as
// the build device — the artifact builds against a generic simulator
// destination and is shared across simulators and runtimes. Inventory names
// the device only from what this host discovered: a provider-reported
// simulator is not on this host, so the host runner cache is not its to warm.
function resolveHostWarmupDevice(
  inventory: DoctorDeviceInventory | undefined,
  appCheckDevice: DeviceInfo | undefined,
): DeviceInfo | undefined {
  const hostDevices = inventory?.hostDevices ?? [];
  if (appCheckDevice) return hostDevices.includes(appCheckDevice) ? appCheckDevice : undefined;
  const simulators = hostDevices.filter(
    (device) => isIosFamily(device) && device.kind === 'simulator',
  );
  return simulators.find((device) => device.booted === true) ?? simulators[0];
}

function resolveDoctorStateDir(sessionStore: SessionStore, sessionName: string): string {
  const sessionsDir = path.dirname(sessionStore.resolveSessionDir(sessionName));
  return path.basename(sessionsDir) === 'sessions' ? path.dirname(sessionsDir) : sessionsDir;
}

async function appendLocalDoctorChecks(params: {
  /** Stops this phase at the doctor deadline; each step checks it before it starts. */
  signal: AbortSignal;
  checks: DoctorCheck[];
  context: HostDiagnosticsContext;
  hostDiagnostics: HostDiagnostics;
  device: DeviceInfo | undefined;
  options: DoctorOptions;
  session: SessionState | undefined;
  inspectFacts?: InspectDeviceRuntimeFacts;
  bindDevice?: BindDeviceRuntime;
  req: DaemonRequest;
  env: HostEnvironment['env'];
}): Promise<void> {
  const {
    signal,
    checks,
    context,
    hostDiagnostics,
    device,
    options,
    session,
    inspectFacts,
    bindDevice,
    req,
    env,
  } = params;
  if (device) {
    await appendDeviceScopedDoctorChecks(checks, {
      signal,
      context,
      hostDiagnostics,
      device,
      options,
      session,
      inspectFacts,
      bindDevice,
      req,
      env,
    });
  }
  if (options.shouldProbeMetro) {
    signal.throwIfAborted();
    appendDoctorCheck(checks, await probeMetro(options.metroHost, options.metroPort, options.kind));
  }
  signal.throwIfAborted();
  appendDoctorChecks(checks, ...(await hostDiagnostics.ambientChecks(context)));
}

async function appendDeviceScopedDoctorChecks(
  checks: DoctorCheck[],
  params: {
    signal: AbortSignal;
    context: HostDiagnosticsContext;
    hostDiagnostics: HostDiagnostics;
    device: DeviceInfo;
    options: DoctorOptions;
    session: SessionState | undefined;
    inspectFacts?: InspectDeviceRuntimeFacts;
    bindDevice?: BindDeviceRuntime;
    req: DaemonRequest;
    env: HostEnvironment['env'];
  },
): Promise<void> {
  const {
    signal,
    context,
    hostDiagnostics,
    device,
    options,
    session,
    inspectFacts,
    bindDevice,
    req,
    env,
  } = params;
  let listInstalledApps: DoctorAppInventory | undefined;
  try {
    listInstalledApps = await resolveDoctorAppInventoryForDoctor({
      signal,
      device,
      req,
      targetApp: options.targetApp,
      inspectFacts,
      bindDevice,
      env,
    });
  } catch (error) {
    // Keep facts/bind/readiness failures inside appendAppChecks' accumulator path so doctor
    // reports a failed target-app check and still runs the remaining device checks.
    listInstalledApps = async () => {
      throw error;
    };
  }
  await appendAppChecks(checks, {
    device,
    session,
    targetApp: options.targetApp,
    listInstalledApps,
  });
  signal.throwIfAborted();
  appendDoctorChecks(checks, ...(await hostDiagnostics.deviceChecks(device, context)));
}

async function resolveDoctorAppInventoryForDoctor(
  params: Parameters<typeof resolveDoctorAppInventory>[0],
): ReturnType<typeof resolveDoctorAppInventory> {
  // Doctor's target-app check preserves its legacy HarmonyOS informational cell; this does not
  // alter the apps command's facts or runtime binding, which remain available independently.
  if (params.device.platform === 'harmonyos') return undefined;
  return resolveDoctorAppInventory(params);
}

async function resolveDoctorAppInventory(params: {
  /** The doctor phase signal: binding, readiness, and the app list all stop with it. */
  signal: AbortSignal;
  device: DeviceInfo;
  req: DaemonRequest;
  targetApp?: string;
  inspectFacts?: InspectDeviceRuntimeFacts;
  bindDevice?: BindDeviceRuntime;
  env: HostEnvironment['env'];
}): Promise<
  ((filter: 'all' | 'user-installed') => Promise<readonly InstalledAppInfo[]>) | undefined
> {
  const { signal, device, req, targetApp, inspectFacts, bindDevice, env } = params;
  if (!targetApp || !inspectFacts || !bindDevice) {
    return undefined;
  }
  const facts = await inspectFacts(device);
  const appFact = facts.operations.listApps;
  const readyFact = facts.operations.ensureReady;
  if (!appFact.available || !readyFact.available) return undefined;
  const runtime: BoundDeviceRuntime<typeof appsRuntimeUse> = await bindDevice(
    device,
    appsRuntimeUse,
    undefined,
    { ...createPlatformRequestScope(req), signal },
  );
  const readyDevice = await ensureAppsRuntimeReady(
    runtime,
    resolveDeviceReadinessInput({ flags: req.flags ?? {}, env }),
  );
  return async (filter) => await listAppsFromRuntime(runtime, readyDevice, filter);
}

function doctorResponse(
  checks: DoctorCheck[],
  options: DoctorOptions,
  scope: { device?: DeviceInfo; includeMetro?: boolean; inventory?: DoctorDeviceInventory } = {},
): DaemonResponse {
  const status = summarizeDoctorStatus(checks);
  return {
    ok: true,
    data: {
      status,
      summary: doctorSummary(status),
      kind: options.kind,
      // approach (b): a resolved/bound device projects to the PUBLIC leaf platform
      // (ios/macos), never the internal `apple`. Falls back to the raw inventory
      // SELECTOR (a user-supplied `--platform` value, which is already a leaf or an
      // explicit `apple` selector the caller typed) when no device was resolved.
      platform: scope.device ? publicPlatformString(scope.device) : scope.inventory?.platform,
      target: scope.device?.target ?? scope.inventory?.target,
      targetApp: options.targetApp,
      metro:
        scope.includeMetro && options.shouldProbeMetro
          ? { host: options.metroHost, port: options.metroPort }
          : undefined,
      checks: sortChecks(checks),
    } satisfies DoctorCommandResult,
  };
}
