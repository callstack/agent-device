import type { CommandFlags, DaemonWireRequest } from '@agent-device/contracts/command';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  executeMaestroFlow,
  inspectMaestroFlow,
  type MaestroFlow,
  type MaestroPlatform,
} from '@agent-device/maestro';
import { AppError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  collectReplayShellEnv,
  parseReplayCliEnvEntries,
  readReplayCliEnvEntries,
  readReplayShellEnvSource,
} from '@agent-device/ad-script';
import { createDaemonMaestroRuntimePort } from '../daemon-port/daemon-runtime-port.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createMaestroReplayObserver } from './session-replay-maestro-observer.ts';
import { maestroOperationDispatchRequest } from './session-replay-maestro-request.ts';
import {
  buildTypedMaestroReplayErrorResponse,
  buildTypedMaestroSuccessResponse,
} from './session-replay-maestro-response.ts';
import type { ReplayScriptSourceBundle } from '@agent-device/contracts/replay';
import type {
  ReplayBackendCommand,
  ReplayBackendHost,
  ReplayDispatchRequest,
  ReplaySessionStore,
} from '@agent-device/contracts/replay-backend';
import {
  errorResponse,
  type DaemonResponse,
  type SessionRuntimeHints,
} from '@agent-device/kernel/contracts';

type TypedMaestroReplayState = {
  snapshotStart: number;
};

type TypedMaestroReplayPreparation = Readonly<{
  host: ReplayBackendHost;
  command: ReplayBackendCommand;
  bundle: ReplayScriptSourceBundle;
}>;

type TypedMaestroReplayExecution = TypedMaestroReplayPreparation &
  Readonly<{
    startedAt: number;
    state: TypedMaestroReplayState;
  }>;

type TypedMaestroReplayContext = {
  filePath: string;
  flow: MaestroFlow;
  device?: DeviceInfo;
  platform: Extract<MaestroPlatform, 'android' | 'ios'>;
  target: string;
  runtimeHints: SessionRuntimeHints | undefined;
  defaults: Record<string, string>;
  env: Record<string, string>;
  signal: AbortSignal | undefined;
};

type MaestroReplayBinding = Pick<
  TypedMaestroReplayContext,
  'device' | 'platform' | 'target' | 'runtimeHints'
>;

export async function runTypedMaestroReplay(
  host: ReplayBackendHost,
  command: ReplayBackendCommand,
): Promise<DaemonResponse> {
  const { request: req } = command;
  const bundle = req.flags?.replayScriptSource;
  if (!bundle) return errorResponse('INVALID_ARGS', host.scriptSourceRequiredMessage);
  if (req.flags?.saveScript !== undefined) {
    return errorResponse(
      'INVALID_ARGS',
      'Maestro YAML does not support --save-script; ADR 0012 repair recording applies only to .ad scripts.',
    );
  }
  const startedAt = Date.now();
  const state: TypedMaestroReplayState = { snapshotStart: 0 };
  try {
    return await executeTypedMaestroReplay({
      host,
      command,
      bundle,
      startedAt,
      state,
    });
  } catch (error) {
    return await buildTypedMaestroReplayErrorResponse(host, {
      command,
      replayPath: bundle.entry,
      state,
      outcome: { ok: false, error },
    });
  }
}

async function executeTypedMaestroReplay(
  params: TypedMaestroReplayExecution,
): Promise<DaemonResponse> {
  const { host, command, bundle, startedAt, state } = params;
  const {
    request: req,
    session: { store: sessionStore },
    tracePath,
    onStep,
  } = command;
  const context = await prepareTypedMaestroReplay({ host, command, bundle });
  // Flow scripts run via node:vm, which is not a security sandbox; only trust them
  // for flows that did not arrive over the daemon's remote HTTP surface.
  const publicNetworkOnly = command.publicNetworkOnly === true;
  const port = createMaestroReplayPort({
    host,
    command,
    device: context.device,
    platform: context.platform,
    runtimeHints: context.runtimeHints,
    sourcePath: context.filePath,
    publicNetworkOnly,
  });
  state.snapshotStart = sessionStore.get()?.snapshotDiagnostics?.samples.length ?? 0;
  const outcome = await executeMaestroFlow(context.flow, port, {
    defaults: context.defaults,
    env: context.env,
    platform: context.platform,
    target: context.target,
    runtimeHints: context.runtimeHints,
    signal: context.signal,
    from: req.flags?.replayFrom,
    planDigest: req.flags?.replayPlanDigest,
    trustedScripts: !publicNetworkOnly,
    // #1802: `runFlow` includes resolve out of the caller's bundle, so a local
    // and a remote run compile the same flow closure.
    readSource: (includePath) => host.readScriptSourceFile(bundle, includePath),
    observer: createMaestroReplayObserver({
      appendTraceEvent: command.appendTraceEvent ?? host.appendTraceEvent,
      filePath: context.filePath,
      tracePath,
      onStep,
    }),
  });
  if (!outcome.ok) {
    return await buildTypedMaestroReplayErrorResponse(host, {
      command,
      replayPath: bundle.entry,
      state,
      outcome,
    });
  }
  return buildTypedMaestroSuccessResponse({
    outcome,
    command,
    startedAt,
    snapshotStart: state.snapshotStart,
  });
}

async function prepareTypedMaestroReplay(
  params: TypedMaestroReplayPreparation,
): Promise<TypedMaestroReplayContext> {
  const { host, command, bundle } = params;
  const {
    request: req,
    session: { name: sessionName, store: sessionStore },
  } = command;
  const filePath = bundle.entry;
  const flow = inspectMaestroFlow(host.readScriptSourceFile(bundle, filePath), filePath);
  // `sessionName` is the resolved store key, so the lookup carries the address a selector
  // conflict must tell the caller to close or reuse.
  const sessionRef = sessionStore.lookup();
  const session = sessionRef?.session;
  if (sessionRef) sessionStore.assertSelectorMatches(req.flags);
  const binding = await resolveMaestroReplayBinding({
    host,
    req,
    env: command.host.env,
    sessionStore,
    sessionName,
    session,
    flow,
  });
  return {
    filePath,
    flow,
    ...binding,
    defaults: buildTypedMaestroDefaults({
      host,
      req,
      sessionName,
      filePath,
      hostCwd: command.host.cwd,
      platform: binding.platform,
      target: binding.target,
    }),
    env: buildTypedMaestroEnv(req, command.host.env),
    signal: host.requestSignal(req.meta?.requestId),
  };
}

async function resolveMaestroReplayBinding(params: {
  host: ReplayBackendHost;
  req: DaemonWireRequest;
  env: EnvMap;
  sessionStore: ReplaySessionStore;
  sessionName: string;
  session: ReturnType<ReplaySessionStore['get']>;
  flow: MaestroFlow;
}): Promise<MaestroReplayBinding> {
  const { host, req, env, sessionStore, sessionName, session, flow } = params;
  const requestedPlatform = req.flags?.platform;
  const device =
    session?.device ??
    (requestedPlatform === 'android' || requestedPlatform === 'ios'
      ? undefined
      : await host.resolveTargetDevice(
          req.flags ?? {},
          {
            appTarget: flow.appTarget,
            platform: requestedPlatform,
          },
          env,
        ));
  const platform = resolveMaestroPlatform(req, device);
  const runtimeHints = resolveReplayRuntimeHints({
    req,
    sessionStore,
    sessionName,
    device,
    platform,
  });
  return await completeMaestroRuntimeBinding({
    host,
    req,
    env,
    sessionStore,
    sessionName,
    device,
    platform,
    target: resolveMaestroTarget(req, device),
    runtimeHints,
    flow,
  });
}

async function completeMaestroRuntimeBinding(
  params: {
    host: ReplayBackendHost;
    req: DaemonWireRequest;
    env: EnvMap;
    sessionStore: ReplaySessionStore;
    sessionName: string;
    flow: MaestroFlow;
  } & MaestroReplayBinding,
): Promise<MaestroReplayBinding> {
  if (params.device || !requiresDeviceRuntimeDefaults(params.runtimeHints)) return params;
  const device = await params.host.resolveTargetDevice(
    params.req.flags ?? {},
    {
      appTarget: params.flow.appTarget,
      platform: params.platform,
    },
    params.env,
  );
  return {
    device,
    platform: params.platform,
    target: resolveMaestroTarget(params.req, device),
    runtimeHints: resolveReplayRuntimeHints({
      req: params.req,
      sessionStore: params.sessionStore,
      sessionName: params.sessionName,
      device,
      platform: params.platform,
    }),
  };
}

function resolveReplayRuntimeHints(params: {
  req: DaemonWireRequest;
  sessionStore: ReplaySessionStore;
  sessionName: string;
  device?: DeviceInfo;
  platform?: Extract<MaestroPlatform, 'android' | 'ios'>;
}): SessionRuntimeHints | undefined {
  return params.sessionStore.resolveOpenRuntimeHints({
    request: params.req,
    device: params.device,
    platform: params.platform,
  });
}

function requiresDeviceRuntimeDefaults(runtimeHints: SessionRuntimeHints | undefined): boolean {
  return (
    runtimeHints?.metroPort !== undefined &&
    runtimeHints.metroHost === undefined &&
    runtimeHints.bundleUrl === undefined
  );
}

function buildTypedMaestroDefaults(params: {
  host: ReplayBackendHost;
  req: DaemonWireRequest;
  sessionName: string;
  filePath: string;
  hostCwd: string;
  platform: Extract<MaestroPlatform, 'android' | 'ios'>;
  target: string;
}): Record<string, string> {
  return {
    ...params.host.buildBuiltinVars({
      req: params.req,
      sessionName: params.sessionName,
      resolvedPath: params.filePath,
      hostCwd: params.hostCwd,
    }),
    AD_PLATFORM: params.platform,
    AD_TARGET: params.target,
  };
}

function buildTypedMaestroEnv(req: DaemonWireRequest, hostEnv: EnvMap): Record<string, string> {
  return {
    ...collectReplayShellEnv(
      readReplayShellEnvSource(req.flags?.replayShellEnv, hostEnv),
      'maestro',
    ),
    ...parseReplayCliEnvEntries(readReplayCliEnvEntries(req.flags?.replayEnv), 'maestro'),
  };
}

function createMaestroReplayPort(params: {
  host: ReplayBackendHost;
  command: ReplayBackendCommand;
  device: DeviceInfo | undefined;
  platform: Extract<MaestroPlatform, 'android' | 'ios'>;
  runtimeHints: SessionRuntimeHints | undefined;
  sourcePath: string;
  publicNetworkOnly: boolean;
}) {
  const { command, device, platform, runtimeHints, sourcePath, publicNetworkOnly } = params;
  const { request: req, invoke } = command;
  const readLaunchArgumentRefusal = command.readLaunchArgumentRefusal;
  const replay: ReplayDispatchRequest = {
    ...req,
    ...(command.dispatch ? { dispatch: command.dispatch } : {}),
  };
  return createDaemonMaestroRuntimePort({
    readSnapshotClickabilityEvidence: params.host.readSnapshotClickabilityEvidence,
    assertSnapshotScreenOrigin: params.host.assertSnapshotScreenOrigin,
    host: command.host,
    runCommand: params.host.runCommand,
    emitDiagnostic: params.host.emitDiagnostic,
    registerSensitiveValue: params.host.registerSensitiveValue,
    invoke: (operation) => invoke(maestroOperationDispatchRequest(replay, operation, runtimeHints)),
    flags: maestroRuntimeDeviceFlags(device, platform, req.flags, publicNetworkOnly),
    publicNetworkOnly,
    platform,
    sourcePath,
    // The owner's launch-argument capability, forwarded as-is: the host reads the device lazily,
    // so an explicit platform without a session still meets the refusal before its first launch.
    ...(readLaunchArgumentRefusal ? { readLaunchArgumentRefusal } : {}),
    dependencies: {
      now: Date.now,
      sleep: async (milliseconds, abortSignal) => {
        await sleep(milliseconds, undefined, { signal: abortSignal });
      },
    },
  });
}

function maestroRuntimeDeviceFlags(
  device: DeviceInfo | undefined,
  platform: Extract<MaestroPlatform, 'android' | 'ios'>,
  requestedFlags: CommandFlags | undefined,
  publicNetworkOnly: boolean,
): CommandFlags {
  if (!device) return unresolvedMaestroRuntimeDeviceFlags(platform, requestedFlags);
  const flags: CommandFlags = {
    platform,
    target: device.target,
    noRecord: true,
    ...(requestedFlags?.testIme === undefined ? {} : { testIme: requestedFlags.testIme }),
  };
  if (platform === 'android') return { ...flags, serial: device.id };
  return {
    ...flags,
    udid: device.id,
    ...(!publicNetworkOnly && device.simulatorSetPath
      ? { iosSimulatorDeviceSet: device.simulatorSetPath }
      : {}),
  };
}

function unresolvedMaestroRuntimeDeviceFlags(
  platform: Extract<MaestroPlatform, 'android' | 'ios'>,
  requestedFlags: CommandFlags | undefined,
): CommandFlags {
  const flags: CommandFlags = {
    platform,
    target: requestedFlags?.target ?? 'mobile',
    noRecord: true,
    ...(requestedFlags?.testIme === undefined ? {} : { testIme: requestedFlags.testIme }),
  };
  if (requestedFlags?.device !== undefined) flags.device = requestedFlags.device;
  if (requestedFlags?.serial !== undefined) flags.serial = requestedFlags.serial;
  return platform === 'android'
    ? unresolvedAndroidMaestroFlags(flags, requestedFlags)
    : unresolvedIosMaestroFlags(flags, requestedFlags);
}

function unresolvedAndroidMaestroFlags(
  flags: CommandFlags,
  requestedFlags: CommandFlags | undefined,
): CommandFlags {
  if (requestedFlags?.androidDeviceAllowlist) {
    flags.androidDeviceAllowlist = requestedFlags.androidDeviceAllowlist;
  }
  return flags;
}

function unresolvedIosMaestroFlags(
  flags: CommandFlags,
  requestedFlags: CommandFlags | undefined,
): CommandFlags {
  if (requestedFlags?.udid !== undefined) flags.udid = requestedFlags.udid;
  if (requestedFlags?.iosSimulatorDeviceSet) {
    flags.iosSimulatorDeviceSet = requestedFlags.iosSimulatorDeviceSet;
  }
  return flags;
}

function resolveMaestroPlatform(
  req: DaemonWireRequest,
  sessionDevice: DeviceInfo | undefined,
): Extract<MaestroPlatform, 'android' | 'ios'> {
  const platform = req.flags?.platform;
  if (platform === 'android' || platform === 'ios') return platform;
  if (sessionDevice?.platform === 'android') return 'android';
  if (
    sessionDevice?.platform === 'apple' &&
    (sessionDevice.appleOs === 'ios' || sessionDevice.appleOs === 'ipados')
  )
    return 'ios';
  throw new AppError(
    'INVALID_ARGS',
    'Maestro replay requires --platform android|ios or an active mobile session.',
  );
}

function resolveMaestroTarget(
  req: DaemonWireRequest,
  sessionDevice: DeviceInfo | undefined,
): string {
  return typeof req.flags?.target === 'string'
    ? req.flags.target
    : (sessionDevice?.target ?? 'mobile');
}
