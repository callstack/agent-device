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
import { targetAppCheck } from './session-doctor-app.ts';
import {
  appendDeviceInventoryCheck,
  createDoctorLocalInventory,
  isDoctorInventoryDeadlineError,
  type DoctorDeviceInventory,
  resolveDoctorDeviceForAppCheck,
  resolveSolePhysicalIosDoctorDevice,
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
import { createDoctorDeadline, type DoctorDeadline } from './session-doctor-deadline.ts';
import { createPlatformRequestScope } from '../../core/platform-request-scope.ts';
import type { DoctorCheck, DoctorCommandResult } from '@agent-device/contracts/observability';
import type {
  HostDiagnostics,
  HostDiagnosticsContext,
} from '@agent-device/contracts/host-diagnostics';
import { resolveDeviceReadinessInput } from '../../core/device-readiness-input.ts';
import { composeAndroidEmulatorLaunchStop } from '../android-emulator-launch-stop.ts';
import { requestCwd } from '../../core/context.ts';
import { listSessionSelectorConflicts } from '../../core/session-selector.ts';
import type { DaemonPlatformServices } from '../../core/platform-services.ts';
import type { InstalledAppInfo } from '@agent-device/contracts/app-inventory-runtime';
import type { BoundDeviceRuntime } from '@agent-device/contracts/platform-runtime';
import { appsRuntimeUse } from '@agent-device/contracts/platform-runtime-operations';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../core/request-runtime-binding.ts';
import { ensureAppsRuntimeReady, listAppsFromRuntime } from '../../execution/apps-runtime.ts';

type DoctorParams = {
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
  platformServices: DaemonPlatformServices;
  /** This daemon's policy denies `device-shutdown`, so a failed boot's launch stop may not signal. */
  deviceShutdownDenied?: boolean;
};

export async function handleDoctorCommand(params: DoctorParams): Promise<DaemonResponse | null> {
  if (params.req.command !== PUBLIC_COMMANDS.doctor) return null;
  const deadline = createDoctorDeadline(params.req.meta?.requestId);
  try {
    const response = await runDoctor(params, deadline);
    deadline.throwIfCanceled();
    return response;
  } finally {
    deadline.close();
  }
}

async function runDoctor(params: DoctorParams, deadline: DoctorDeadline): Promise<DaemonResponse> {
  const { req, sessionName, sessionStore, androidAdbExecutor, inspectFacts, bindDevice } = params;

  const hostDiagnostics = requireHostDiagnostics(params.hostDiagnostics);

  const session = params.doctorSession?.current()?.session;
  const options = readDoctorOptions(req, session);
  const stateDir = resolveDoctorStateDir(sessionStore, sessionName);
  const checks: DoctorCheck[] = [];
  // Remote doctor keeps its connection-setup-only scope: only a local daemon
  // probes the local PATH.
  const pathProbe = options.remote
    ? undefined
    : await deadline.within((signal) => probeFirstPathInstall(params.host.env, signal));
  const install = agentDeviceCheck(
    readVersion(),
    stateDir,
    pathProbe?.kind === 'settled' ? pathProbe.value : null,
  );
  appendDoctorChecks(
    checks,
    pathProbe?.kind === 'deadline'
      ? {
          ...install,
          status: 'warn',
          summary: `${install.summary}. Doctor reached its deadline while checking PATH. Device checks did not run.`,
        }
      : install,
    ...remoteConnectionChecks(req, { required: options.remote }),
    ...sessionChecks(req, sessionStore, sessionName, session, { remote: options.remote }),
  );

  if (options.remote || pathProbe?.kind === 'deadline') {
    return doctorResponse(checks, options);
  }

  const localInventory = createDoctorLocalInventory(deadline);
  const context = hostDiagnosticsContext(
    options,
    stateDir,
    androidAdbExecutor,
    localInventory,
    deadline,
  );
  const inventory = await appendDeviceInventoryCheck(
    checks,
    req,
    session,
    params.host.env,
    deadline,
  );
  let appCheckDevice = session?.device;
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
  await appendLocalDoctorChecks({
    deadline,
    checks,
    context,
    hostDiagnostics,
    device: appCheckDevice,
    inventory,
    options,
    session,
    sessionName,
    sessionStore,
    inspectFacts,
    bindDevice,
    platformServices: params.platformServices,
    deviceShutdownDenied: params.deviceShutdownDenied === true,
    req,
    env: params.host.env,
  });
  if (deadline.spent()) return answer();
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
  deadline: DoctorDeadline,
): HostDiagnosticsContext {
  const { signal, remainingMs } = deadline;
  return Object.freeze({
    stateDir,
    signal,
    remainingMs,
    metroPort: options.metroPort,
    shouldProbeMetro: options.shouldProbeMetro,
    isProviderDevice: (device: DeviceInfo) => isActiveProviderDevice(device),
    emitProgress: (message: string) => {
      if (!signal.aborted) emitRequestProgress({ type: 'command', status: 'progress', message });
    },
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
  deadline: DoctorDeadline;
  checks: DoctorCheck[];
  context: HostDiagnosticsContext;
  hostDiagnostics: HostDiagnostics;
  device: DeviceInfo | undefined;
  inventory: DoctorDeviceInventory | undefined;
  options: DoctorOptions;
  session: SessionState | undefined;
  sessionName: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  bindDevice?: BindDeviceRuntime;
  platformServices: DaemonPlatformServices;
  deviceShutdownDenied: boolean;
  req: DaemonRequest;
  env: HostEnvironment['env'];
}): Promise<void> {
  const {
    deadline,
    checks,
    context,
    hostDiagnostics,
    device,
    inventory,
    options,
    session,
    sessionName,
    sessionStore,
    inspectFacts,
    bindDevice,
    platformServices,
    deviceShutdownDenied,
    req,
    env,
  } = params;
  const stage = async (read: (signal: AbortSignal) => Promise<readonly DoctorCheck[]>) => {
    const result = await deadline.within(read);
    if (result.kind === 'settled') appendDoctorChecks(checks, ...result.value);
  };
  const { targetApp } = options;
  if (device && targetApp) {
    await stage(async (signal) => [
      await targetAppCheck({
        device,
        session,
        targetApp,
        listInstalledApps: () =>
          readDoctorApps({
            signal,
            device,
            req,
            sessionName,
            sessionStore,
            inspectFacts,
            bindDevice,
            platformServices,
            deviceShutdownDenied,
            env,
          }),
      }),
    ]);
  }
  // Doctor may run in a session whose device is not the one the caller names.
  const namesOtherDevice =
    session !== undefined && listSessionSelectorConflicts(session, req.flags).length > 0;
  const deviceCheckDevice =
    (namesOtherDevice ? undefined : device) ?? resolveSolePhysicalIosDoctorDevice(inventory);
  if (deviceCheckDevice) {
    await stage(async () => await hostDiagnostics.deviceChecks(deviceCheckDevice, context));
  }
  if (options.shouldProbeMetro) {
    await stage(async (signal) => [
      await probeMetro(options.metroHost, options.metroPort, options.kind, { signal }),
    ]);
  }
  await stage(async () => await hostDiagnostics.ambientChecks(context));
}

async function readDoctorApps(params: {
  signal: AbortSignal;
  device: DeviceInfo;
  req: DaemonRequest;
  sessionName: string;
  sessionStore: SessionStore;
  inspectFacts?: InspectDeviceRuntimeFacts;
  bindDevice?: BindDeviceRuntime;
  platformServices: DaemonPlatformServices;
  deviceShutdownDenied: boolean;
  env: HostEnvironment['env'];
}): Promise<readonly InstalledAppInfo[] | undefined> {
  const { signal, device, req, inspectFacts, bindDevice, env } = params;
  // HarmonyOS keeps its informational doctor row even when the apps command is available.
  if (device.platform === 'harmonyos' || !inspectFacts || !bindDevice) return undefined;
  const facts = await inspectFacts(device);
  signal.throwIfAborted();
  const appFact = facts.operations.listApps;
  const readyFact = facts.operations.ensureReady;
  if (!appFact.available || !readyFact.available) return undefined;
  const runtime: BoundDeviceRuntime<typeof appsRuntimeUse> = await bindDevice(
    device,
    appsRuntimeUse,
    undefined,
    { ...createPlatformRequestScope(req), signal },
  );
  signal.throwIfAborted();
  const readyDevice = await ensureAppsRuntimeReady(runtime, {
    ...resolveDeviceReadinessInput({
      flags: req.flags ?? {},
      env,
      stopUnownedAndroidEmulatorLaunch: composeAndroidEmulatorLaunchStop({
        sessionStore: params.sessionStore,
        sessionName: params.sessionName,
        workspace: requestCwd(req, params.sessionStore.host),
        command: req.command,
        callerCwd: req.meta?.cwd,
        deviceShutdownDenied: params.deviceShutdownDenied,
      }),
    }),
    skipRunnerWarmup: true,
  });
  signal.throwIfAborted();
  return listAppsFromRuntime(runtime, readyDevice, 'all');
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
