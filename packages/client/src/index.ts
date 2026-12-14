import type { ReplayBackendResolver } from '@agent-device/contracts/replay-backend';
import type {
  CommandFlags,
  InternalClientConfig,
  InternalRequestOptions,
} from '@agent-device/contracts/command';
import { readPostGestureOutcome } from '@agent-device/contracts/snapshot';
import {
  readSerializedSnapshotCaptureAnnotations,
  readSnapshotDiagnosticsSummary,
} from '@agent-device/contracts/capture';
import type {
  AgentDeviceClientConfig,
  AgentDeviceDaemonTransport,
  AppCloseOptions,
  AppDeployOptions,
  AppInstallFromSourceOptions,
  AppInstallOptions,
  AppListOptions,
  AppOpenOptions,
  CaptureScreenshotOptions,
  CaptureScreenshotResult,
  CaptureSnapshotOptions,
  CaptureSnapshotResult,
  DaemonBinding,
  DaemonLifecycle,
  DeviceSelectionMetadata,
  FlingOptions,
  MaterializationReleaseOptions,
  NetworkLogsExportResult,
  NetworkOptions,
  PanOptions,
  PinchOptions,
  RotateGestureOptions,
  SessionSaveScriptOptions,
  SessionSaveScriptResult,
  TransformGestureOptions,
} from '@agent-device/contracts/client';
import type { AgentArtifactsResult } from '@agent-device/contracts/observability';
import type { MetroPrepareOptions } from '@agent-device/contracts/remote';
import {
  isNonDefaultResponseLevel,
  readResponseCoordinates,
  type ResponseCoordinates,
  type ResponseLevel,
} from '@agent-device/kernel/contracts';
import { AppError, throwDaemonError } from '@agent-device/kernel/errors';
import { createRequestId } from '@agent-device/host-kit/diagnostics';
import {
  buildMeta,
  normalizeDeployResult,
  normalizeDevice,
  normalizeDeviceSelection,
  normalizeOpenSnapshotComposition,
  normalizeInstallFromSourceResult,
  normalizeLaunchConfirmation,
  normalizeMaterializationReleaseResult,
  normalizeOpenDevice,
  normalizeRuntimeHints,
  normalizeSession,
  normalizeStartupSample,
  normalizeTargetShutdownResult,
  readOptionalString,
  readRequiredString,
  readScriptDeliveryDisclosure,
  readSnapshotNodes,
  resolveSessionName,
} from './client-normalizers.ts';
import { INTERNAL_COMMANDS } from '@agent-device/command-registry/catalog';
import {
  buildRequestFlags,
  type AgentDeviceClient,
  type DevicePin,
  prepareDaemonCommandRequest,
  type DaemonCommandName,
} from '@agent-device/command-surface';
import type { CommandResult } from '@agent-device/command-registry/command-result';
import { createDaemonTransport, createRequestGuard } from '@agent-device/daemon-client';
import {
  daemonBaseUrlIsLocal,
  resolveDaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import * as devServer from '@agent-device/react-native';
import type { MetroAppTarget } from '@agent-device/react-native';
import {
  asOptionalRecord,
  readPresentedSurfaceFact,
  readSnapshotKeyboardBandFact,
} from '@agent-device/kernel/record';
import { readSnapshotViewportSize } from '@agent-device/kernel/rect';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { createLeaseClient } from './lease-client.ts';
import { normalizeScreenshotCaptureResult } from './screenshot-result.ts';

export { pickScreenshotResultData } from './screenshot-result.ts';

type ClientDependencies = {
  transport?: AgentDeviceDaemonTransport;
  host?: HostEnvironment;
};

// Narrow the SDK signature only. The CLI and embedded host use the same factory with internal options.
/** Create an SDK client with optional host and transport overrides. */
export const createSdkClient: (
  config?: AgentDeviceClientConfig,
  deps?: ClientDependencies,
) => AgentDeviceClient = createAgentDeviceClient;

export function createAgentDeviceClient(
  config: InternalClientConfig = {},
  deps: ClientDependencies & {
    /** The embedded runtime registry, shared by source preparation and execution. */
    resolveReplayBackend?: ReplayBackendResolver;
    /** The operator-configured device selector enforced on every request. */
    devicePin?: DevicePin;
  } = {},
): AgentDeviceClient {
  const host = deps.host ?? captureHostEnvironment(process);
  const transport = deps.transport ?? createDaemonTransport(host);
  // A typo in a JSON or JS config must not fall through to the default and manage a daemon.
  readDaemonLifecycle(config.daemonLifecycle);
  // A pin on one daemon instance is read once, here: every request of this client authenticates with
  // it, so a value that never validated must never reach a request.
  const daemonBinding = readDaemonBinding(config.daemonBinding);
  // The dev-server helpers take the client's host explicitly.
  const prepareMetroRuntime = (input: Parameters<typeof devServer.prepareMetroRuntime>[0]) =>
    devServer.prepareMetroRuntime(input, host);
  const { reloadMetro } = devServer;
  const withHost = <Options extends { session: string }>(options: Options) => ({
    ...options,
    host,
  });
  const clearMetroSessionHintsQuietly = (options: { session: string; stateDir?: string }) =>
    devServer.clearMetroSessionHintsQuietly(withHost(options));
  const recordPreparedMetroSession = (
    options: { session: string; stateDir?: string },
    result: Parameters<typeof devServer.recordPreparedMetroSession>[1],
  ) => devServer.recordPreparedMetroSession(withHost(options), result);
  const recordOpenedMetroSession = (
    options: { session: string; stateDir?: string },
    input: Parameters<typeof devServer.recordOpenedMetroSession>[1],
  ) => devServer.recordOpenedMetroSession(withHost(options), input);
  const readMetroSessionRuntime = (options: { session: string; stateDir?: string }) =>
    devServer.readMetroSessionRuntime(withHost(options));
  const readMetroSessionAppTarget = (options: { session: string; stateDir?: string }) =>
    devServer.readMetroSessionAppTarget(withHost(options));

  // A non-default responseLevel (digest/full) makes the daemon return a leveled
  // shape; the per-command client normalizers assume the default shape, so the
  // capture methods pass the leveled payload through unnormalized instead.
  const isLeveledResponse = (options: { responseLevel?: ResponseLevel }): boolean =>
    isNonDefaultResponseLevel(options.responseLevel ?? config.responseLevel);

  const execute = async (
    command: string,
    positionals: string[] = [],
    options: InternalRequestOptions = {},
    metadataFlags?: Partial<CommandFlags>,
    input?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const merged = mergeClientOptions(config, options);
    // The id is generated before the guard so a canceled call names itself in `request.meta`, and
    // the daemon's diagnostics for the request the transport goes on to cancel carry the same id
    // the caller's rejection carries.
    const requestId = merged.requestId ?? createRequestId();
    const cancellation = createRequestGuard({ signal: merged.signal, requestId });
    cancellation.refuseIfAborted();
    const request = {
      session: resolveSessionName(merged.session),
      command,
      positionals,
      ...(input ? { input } : {}),
      flags: buildRequestFlags(merged, metadataFlags),
      runtime: merged.runtime,
      meta: {
        ...buildMeta(merged),
        requestId,
        ...(deps.devicePin ? { devicePin: deps.devicePin } : {}),
      },
    };
    if (deps.devicePin) {
      const { assertRequestHonorsDevicePin, effectiveDevicePinSelector } =
        await import('@agent-device/device-selection/device-selection-resolver');
      assertRequestHonorsDevicePin(deps.devicePin, request);
      Object.assign(request.flags, effectiveDevicePinSelector(deps.devicePin, request.flags));
    }
    // `signal` rides the transport context (it is a live object, never wire data), and the guard
    // answers for a custom transport that ignores it: the caller's promise settles on abort either
    // way. The built-in transport closes the request's connection, which is what makes the daemon
    // mark the request canceled.
    const response = await cancellation.guard(
      async () =>
        await transport(request, {
          authToken: merged.daemonAuthToken,
          signal: merged.signal,
          ...(daemonBinding ? { daemonBinding } : {}),
        }),
    );
    if (!response.ok) {
      throwDaemonError(response.error);
    }
    return (response.data ?? {}) as Record<string, unknown>;
  };

  const listSessions = async (options = {}) => {
    const data = await execute(INTERNAL_COMMANDS.sessionList, [], options);
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    return sessions.map(normalizeSession);
  };

  const executeCommand = async <T>(
    command: DaemonCommandName,
    options: InternalRequestOptions = {},
  ): Promise<T> => {
    // The configured unit decides, before the send, whether a batch step's pixel amounts may
    // carry a fraction.
    const coordinateUnit = mergeClientOptions(config, options).coordinateUnit;
    const request = await prepareDaemonCommandRequest(
      command,
      coordinateUnit === undefined ? options : { ...options, coordinateUnit },
      host,
      deps,
    );
    return (await execute(
      request.command,
      request.positionals,
      request.options,
      request.metadataFlags,
      request.input,
    )) as T;
  };

  const resolveRequestSession = (options: InternalRequestOptions = {}) =>
    resolveSessionName(mergeClientOptions(config, options).session);

  return {
    command: {
      wait: async (options) => await executeCommand<CommandResult<'wait'>>('wait', options),
      alert: async (options = {}) => await executeCommand('alert', options),
      appState: async (options = {}) =>
        await executeCommand<CommandResult<'appstate'>>('appstate', options),
      back: async (options = {}) => await executeCommand<CommandResult<'back'>>('back', options),
      home: async (options = {}) => await executeCommand<CommandResult<'home'>>('home', options),
      orientation: async (options) =>
        await executeCommand<CommandResult<'orientation'>>('orientation', options),
      fold: async (options) => await executeCommand<CommandResult<'fold'>>('fold', options),
      appSwitcher: async (options = {}) =>
        await executeCommand<CommandResult<'app-switcher'>>('app-switcher', options),
      actionButton: async (options = {}) =>
        await executeCommand<CommandResult<'action-button'>>('action-button', options),
      shake: async (options = {}) => await executeCommand<CommandResult<'shake'>>('shake', options),
      keyboard: async (options = {}) =>
        await executeCommand<CommandResult<'keyboard'>>('keyboard', options),
      clipboard: async (options) =>
        await executeCommand<CommandResult<'clipboard'>>('clipboard', options),
      tvRemote: async (options) =>
        await executeCommand<CommandResult<'tv-remote'>>('tv-remote', options),
      hardwareButton: async (options) =>
        await executeCommand<CommandResult<'hardware-button'>>('hardware-button', options),
      lockScreen: async (options) =>
        await executeCommand<CommandResult<'lock-screen'>>('lock-screen', options),
      telephony: async (options) =>
        await executeCommand<CommandResult<'telephony'>>('telephony', options),
      reactNative: async (options) => await executeCommand('react-native', options),
      doctor: async (options = {}) =>
        await executeCommand<CommandResult<'doctor'>>('doctor', options),
      prepare: async (options) =>
        await executeCommand<CommandResult<'prepare'>>('prepare', options),
      viewport: async (options) =>
        await executeCommand<CommandResult<'viewport'>>('viewport', options),
    },
    devices: {
      list: async (options = {}) => {
        const data = await executeCommand<Record<string, unknown>>('devices', options);
        const devices = Array.isArray(data.devices) ? data.devices : [];
        return devices.map(normalizeDevice);
      },
      capabilities: async (options = {}) => {
        const data = await executeCommand<Record<string, unknown>>('capabilities', options);
        const availableCommands = Array.isArray(data.availableCommands)
          ? data.availableCommands.filter(
              (command): command is string => typeof command === 'string',
            )
          : [];
        return {
          device: normalizeDevice(data.device),
          availableCommands,
          ...(asOptionalRecord(data.targetReadiness)?.press === 'bounded-geometry'
            ? { targetReadiness: { press: 'bounded-geometry' as const } }
            : {}),
        };
      },
      boot: async (options = {}) => await executeCommand<CommandResult<'boot'>>('boot', options),
      shutdown: async (options = {}) =>
        await executeCommand<CommandResult<'shutdown'>>('shutdown', options),
    },
    sessions: {
      list: async (options = {}) => await listSessions(options),
      // Pure local resolution; mirrors how the daemon client picks its state dir.
      stateDir: async (options = {}) => {
        const merged = mergeClientOptions(config, options);
        return resolveDaemonPaths(merged.stateDir ?? host.env.AGENT_DEVICE_STATE_DIR, {
          env: host.env,
          cwd: host.cwd,
        }).baseDir;
      },
      close: async (options = {}) => {
        const session = resolveRequestSession(options);
        try {
          const data = await executeCommand<Record<string, unknown>>('close', options);
          return {
            session,
            shutdown: normalizeTargetShutdownResult(data.shutdown),
            provider: asOptionalRecord(data.provider),
            savedScript: readOptionalString(data, 'savedScript'),
            ...readScriptDeliveryDisclosure(data),
            identifiers: { session },
          };
        } finally {
          // Close is teardown intent: drop the dev-server binding even if the daemon call fails.
          await clearMetroSessionHintsQuietly({ ...mergeClientOptions(config, options), session });
        }
      },
      saveScript: async (
        options: SessionSaveScriptOptions = {},
      ): Promise<SessionSaveScriptResult> => {
        const data = await execute(
          INTERNAL_COMMANDS.sessionSaveScript,
          options.path !== undefined ? [options.path] : [],
          options,
          { force: options.force },
        );
        const actionCount = data.actionCount;
        if (typeof actionCount !== 'number' || !Number.isInteger(actionCount) || actionCount < 0) {
          throw new AppError(
            'COMMAND_FAILED',
            'Daemon returned an invalid saved-script action count.',
          );
        }
        const publishedSession = readRequiredString(data, 'session');
        return {
          session: publishedSession,
          savedScript: readRequiredString(data, 'savedScript'),
          actionCount,
          identifiers: { session: publishedSession },
        };
      },
      artifacts: async (options = {}) =>
        await executeCommand<AgentArtifactsResult>('artifacts', options),
    },
    apps: {
      install: async (options: AppInstallOptions) =>
        normalizeDeployResult(
          await executeCommand('install', options),
          resolveRequestSession(options),
        ),
      reinstall: async (options: AppDeployOptions) =>
        normalizeDeployResult(
          await executeCommand('reinstall', options),
          resolveRequestSession(options),
        ),
      uninstall: async (options) => await executeCommand('uninstall', options),
      installFromSource: async (options: AppInstallFromSourceOptions) =>
        normalizeInstallFromSourceResult(
          await executeCommand('install-from-source', options),
          resolveRequestSession(options),
        ),
      list: async (options: AppListOptions = {}) => {
        const data = await executeCommand<Record<string, unknown>>('apps', options);
        return Array.isArray(data.apps)
          ? data.apps.filter((app): app is string => typeof app === 'string')
          : [];
      },
      open: async (options: AppOpenOptions) => {
        const session = resolveRequestSession(options);
        const data = await executeCommand<Record<string, unknown>>('open', options);
        const device = normalizeOpenDevice(data);
        const appBundleId = readOptionalString(data, 'appBundleId');
        const appId = appBundleId;
        const selection = normalizeDeviceSelection(data.selection);
        await recordOpenedMetroSession(
          { ...mergeClientOptions(config, options), session },
          {
            explicitRuntime: options.runtime !== undefined,
            runtime: mergeClientOptions(config, options).runtime,
            sessionReused: data.sessionReused === true,
            app: metroAppTargetFromOpen(
              device,
              appBundleId,
              appHostedLocally(config, host, selection),
            ),
          },
        );
        return {
          session,
          ...readScriptDeliveryDisclosure(data),
          sessionStateDir: readOptionalString(data, 'sessionStateDir'),
          runnerLogPath: readOptionalString(data, 'runnerLogPath'),
          requestLogPath: readOptionalString(data, 'requestLogPath'),
          eventLogPath: readOptionalString(data, 'eventLogPath'),
          appName: readOptionalString(data, 'appName'),
          appBundleId,
          appId,
          selection,
          startup: normalizeStartupSample(data.startup),
          runtime: normalizeRuntimeHints(data.runtime),
          device,
          ...normalizeLaunchConfirmation(data),
          ...normalizeOpenSnapshotComposition(data),
          ...optionalCoordinates(data),
          identifiers: {
            session,
            deviceId: device?.id,
            deviceName: device?.name,
            udid: device?.ios?.udid,
            serial: device?.android?.serial,
            appId,
            appBundleId,
          },
        };
      },
      close: async (options: AppCloseOptions = {}) => {
        const session = resolveRequestSession(options);
        const data = await executeCommand<Record<string, unknown>>('close', options);
        return {
          session,
          closedApp: options.app,
          shutdown: normalizeTargetShutdownResult(data.shutdown),
          savedScript: readOptionalString(data, 'savedScript'),
          ...readScriptDeliveryDisclosure(data),
          identifiers: { session },
        };
      },
      push: async (options) => await executeCommand<CommandResult<'push'>>('push', options),
      triggerEvent: async (options) =>
        await executeCommand<CommandResult<'trigger-app-event'>>('trigger-app-event', options),
    },
    materializations: {
      release: async (options: MaterializationReleaseOptions) =>
        normalizeMaterializationReleaseResult(
          await execute(INTERNAL_COMMANDS.releaseMaterializedPaths, [], {
            ...options,
            materializationId: options.materializationId,
          }),
        ),
    },
    leases: createLeaseClient(execute),
    metro: {
      prepare: async (options: MetroPrepareOptions) => {
        const result = await prepareMetroRuntime({
          projectRoot: options.projectRoot ?? config.cwd,
          kind: options.kind,
          publicBaseUrl: options.publicBaseUrl,
          proxyBaseUrl: options.proxyBaseUrl,
          proxyBearerToken: options.bearerToken,
          bridgeScope: options.bridgeScope,
          launchUrl: options.launchUrl,
          companionProfileKey: options.companionProfileKey,
          companionConsumerKey: options.companionConsumerKey,
          metroPort: options.port,
          listenHost: options.listenHost,
          statusHost: options.statusHost,
          startupTimeoutMs: options.startupTimeoutMs,
          probeTimeoutMs: options.probeTimeoutMs,
          reuseExisting: options.reuseExisting,
          installDependenciesIfNeeded: options.installDependenciesIfNeeded,
          runtimeFilePath: options.runtimeFilePath,
          logPath: options.logPath,
        });
        await recordPreparedMetroSession(
          { ...config, session: resolveSessionName(config.session) },
          result,
        );
        return result;
      },
      reload: async (options = {}) => {
        const session = resolveSessionName(config.session);
        const sessionOptions = { ...config, session };
        // Discovery reads this machine: an app's stored address in a simulator container, and this
        // host's listening ports. A client aimed at a non-loopback daemon drives devices on another
        // machine, so its reload keeps the address its hints resolve to and probes nothing here.
        if (!daemonIsLocal(config, host)) {
          return await reloadMetro({
            ...options,
            runtime: (await readMetroSessionRuntime(sessionOptions)) ?? config.runtime,
          });
        }
        return await reloadMetro({
          ...options,
          runtime: (await readMetroSessionRuntime(sessionOptions)) ?? config.runtime,
          host,
          projectRoot: config.cwd ?? host.cwd,
          app: await readMetroSessionAppTarget(sessionOptions),
        });
      },
    },
    capture: {
      snapshot: async (options: CaptureSnapshotOptions = {}) => {
        const session = resolveRequestSession(options);
        const data = await executeCommand<Record<string, unknown>>('snapshot', options);
        // A non-default responseLevel returns the leveled snapshot digest
        // ({ nodeCount, refs, … }); normalizeSnapshotResult expects the full
        // `nodes` tree and would collapse it to an empty snapshot. Pass the
        // leveled payload through verbatim. (Mirrors capture.screenshot; the
        // caller opted into the level, so the runtime value is the leveled shape.)
        if (isLeveledResponse(options)) {
          // Verbatim is not unchecked: the digest carries the presented-surface fact (#3565), which
          // the normalizer skipped above would have read. `readPresentedSurfaceFact` owns its rules.
          const presentedSurface = readPresentedSurfaceFact(data);
          return (presentedSurface === undefined
            ? data
            : { ...data, presentedSurface }) as unknown as CaptureSnapshotResult;
        }
        return normalizeSnapshotResult(data, session);
      },
      screenshot: async (options: CaptureScreenshotOptions = {}) => {
        const session = resolveRequestSession(options);
        const data = await executeCommand<Record<string, unknown>>('screenshot', options);
        // A non-default responseLevel returns a leveled (digest) screenshot shape
        // — `overlayCount`, leveled `overlayRefs`, `artifacts` — that the default
        // normalizer below would drop. Pass the leveled payload through verbatim.
        // (The caller opted into a non-default level, so the static type is the
        // default shape; the runtime value is the leveled payload.)
        if (isLeveledResponse(options)) return data as unknown as CaptureScreenshotResult;
        return normalizeScreenshotCaptureResult(data, session);
      },
      diff: async (options) => await executeCommand<CommandResult<'diff'>>('diff', options),
      audit: async (options) =>
        await executeCommand<CommandResult<'audit'>>('audit', options ?? {}),
    },
    interactions: {
      gesture: async (options) => await executeCommand('gesture', options),
      click: async (options) => await executeCommand('click', options),
      press: async (options) => await executeCommand('press', options),
      longPress: async (options) => await executeCommand('longpress', options),
      hover: async (options) => await executeCommand('hover', options),
      swipe: async (options) => await executeCommand('swipe', options),
      pan: async (options) =>
        await executeCommand('gesture', translatedGestureInput('pan', options)),
      drag: async (options) => await executeCommand('gesture', { ...options, kind: 'drag' }),
      fling: async (options) => await executeCommand('gesture', flingGestureInput(options)),
      swipeGesture: async (options) =>
        await executeCommand('gesture', { ...options, kind: 'swipe' }),
      focus: async (options) => await executeCommand('focus', options),
      type: async (options) => await executeCommand('type', options),
      fill: async (options) => await executeCommand('fill', options),
      scroll: async (options) => await executeCommand('scroll', options),
      pinch: async (options) =>
        await executeCommand('gesture', centeredGestureInput('pinch', options)),
      rotateGesture: async (options) =>
        await executeCommand('gesture', centeredGestureInput('rotate', options)),
      transformGesture: async (options) =>
        await executeCommand('gesture', translatedGestureInput('transform', options)),
      tapGesture: async (options) => await executeCommand('gesture', { ...options, kind: 'tap' }),
      get: async (options) => await executeCommand('get', options),
      is: async (options) => await executeCommand('is', options),
      find: async (options) => await executeCommand('find', options),
    },
    replay: {
      run: async (options) => await executeCommand<CommandResult<'replay'>>('replay', options),
      test: async (options) => await executeCommand<CommandResult<'test'>>('test', options),
    },
    batch: {
      run: async (options) => await executeCommand('batch', options),
    },
    observability: {
      perf: async (options) => await executeCommand('perf', options),
      logs: async (options = {}) => await executeCommand('logs', options),
      events: async (options = {}) => await executeCommand('events', options),
      network: async (options = {}) =>
        options.action === 'export'
          ? await exportNetworkLogs(executeCommand, options, {
              env: host.env,
              cwd: options.cwd ?? config.cwd ?? host.cwd,
            })
          : await executeCommand('network', options),
      audio: async (options = {}) => await executeCommand('audio', options),
    },
    debug: {
      symbols: async (options) => {
        const { symbolicateCrashArtifact } =
          await import('@agent-device/platform-apple/debug-symbols');
        return symbolicateCrashArtifact({
          ...options,
          cwd: options.cwd ?? config.cwd ?? host.cwd,
        });
      },
    },
    recording: {
      record: async (options) => await executeCommand<CommandResult<'record'>>('record', options),
      trace: async (options) => await executeCommand<CommandResult<'trace'>>('trace', options),
    },
    settings: {
      update: async (options) => await executeCommand('settings', options),
    },
  };
}

type ExecuteCommand = <T>(
  command: DaemonCommandName,
  options?: InternalRequestOptions,
) => Promise<T>;

async function exportNetworkLogs(
  executeCommand: ExecuteCommand,
  options: NetworkOptions,
  host: HostEnvironment,
): Promise<NetworkLogsExportResult> {
  if (!options.out?.trim())
    throw new AppError('INVALID_ARGS', 'network export requires --out <path>.');
  options.signal?.throwIfAborted();
  let { provider, providerSessionId } = options;
  if (!providerSessionId) {
    const {
      action: _action,
      limit: _limit,
      include: _include,
      out: _out,
      providerSessionId: _id,
      ...request
    } = options;
    const artifacts = await executeCommand<AgentArtifactsResult>('artifacts', request);
    if ('cloudArtifacts' in artifacts) {
      if (provider && artifacts.provider !== provider)
        throw new AppError('INVALID_ARGS', 'The active session belongs to a different provider.');
      provider = artifacts.provider;
      providerSessionId = artifacts.providerSessionId;
    }
  }
  if (!providerSessionId)
    throw new AppError(
      'INVALID_ARGS',
      'network export needs an active cloud lease or --provider-session <id>.',
    );
  const { primePluginConnections, primedPluginConnection, pluginConnectionNames } =
    await import('@agent-device/plugins/connection');
  await primePluginConnections(host.env);
  if (!provider) {
    const matches = pluginConnectionNames(host.env).filter(
      (name) => primedPluginConnection(name, host.env)?.exportNetworkLogs,
    );
    if (matches.length !== 1)
      throw new AppError(
        'INVALID_ARGS',
        matches.length
          ? 'Choose a network export plugin with --provider.'
          : 'Install a provider plugin supporting network export.',
      );
    provider = matches[0]!;
  }
  const connection = primedPluginConnection(provider, host.env);
  if (!connection?.exportNetworkLogs)
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'The selected provider has no installed network export capability.',
      { provider },
    );
  const { har, entryCount, url } = await connection.exportNetworkLogs({
    ...host,
    signal: options.signal,
    providerSessionId,
  });
  const [fs, path, { resolveUserPath }] = await Promise.all([
    import('node:fs/promises'),
    import('node:path'),
    import('@agent-device/host-kit/path-resolution'),
  ]);
  options.signal?.throwIfAborted();
  const output = resolveUserPath(options.out, host);
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify(har, null, 2) + '\n', { mode: 0o600 });
  return { path: output, provider, providerSessionId, entryCount, url };
}

function translatedGestureInput(
  kind: 'pan' | 'transform',
  options: PanOptions | TransformGestureOptions,
): InternalRequestOptions & Record<string, unknown> {
  const { x, y, dx, dy, ...common } = options;
  return { ...common, kind, origin: { x, y }, delta: { x: dx, y: dy } };
}

function flingGestureInput(
  options: FlingOptions,
): InternalRequestOptions & Record<string, unknown> {
  const { x, y, ...common } = options;
  return { ...common, kind: 'fling', origin: { x, y } };
}

function centeredGestureInput(
  kind: 'pinch' | 'rotate',
  options: PinchOptions | RotateGestureOptions,
): InternalRequestOptions & Record<string, unknown> {
  const { x, y, ...common } = options;
  if ((x === undefined) !== (y === undefined)) {
    throw new AppError('INVALID_ARGS', `gesture ${kind} center requires both x and y`);
  }
  return {
    ...common,
    kind,
    ...(x === undefined && y === undefined ? {} : { origin: { x, y } }),
  };
}

/**
 * Whether this client talks to a daemon on this machine. Discovery in `metro reload` reads local
 * state — a simulator container file, this host's listening ports — so it is only meaningful when
 * the devices the session drives are hosted here too, which for a client is the daemon's machine.
 */
function daemonIsLocal(config: AgentDeviceClientConfig, host: HostEnvironment): boolean {
  return daemonBaseUrlIsLocal(config.daemonBaseUrl ?? host.env.AGENT_DEVICE_DAEMON_BASE_URL);
}

/**
 * Whether `open` proved where the session's device runs. A daemon on another machine proves the device
 * is not on this one: the record is written here, so nothing here can read that device's state, and the
 * answer is `false`. On a local daemon the device's origin decides: `true` when the daemon resolved it
 * from its own inventory, `false` when it came from a provider, and `undefined` when the answer says
 * nothing, which keeps whatever an earlier open proved for the same device.
 */
function appHostedLocally(
  config: AgentDeviceClientConfig,
  host: HostEnvironment,
  selection: DeviceSelectionMetadata | undefined,
): boolean | undefined {
  if (!daemonIsLocal(config, host)) return false;
  if (selection?.source === 'local') return true;
  if (selection?.source === 'provider') return false;
  return undefined;
}

/**
 * The app an `open` launched, in the shape the Metro reload discovery reads back. Only an iOS or
 * Android app with a resolved device and bundle id is worth recording: anything else has no
 * app-reported dev server to look up.
 */
function metroAppTargetFromOpen(
  device: ReturnType<typeof normalizeOpenDevice>,
  appBundleId: string | undefined,
  hostedLocally: boolean | undefined,
): MetroAppTarget | undefined {
  if (!device || !appBundleId) return undefined;
  if (device.platform !== 'ios' && device.platform !== 'android') return undefined;
  return {
    platform: device.platform,
    deviceId: device.id,
    ...(device.kind ? { deviceKind: device.kind } : {}),
    appId: appBundleId,
    ...(device.ios?.simulatorSetPath ? { simulatorSetPath: device.ios.simulatorSetPath } : {}),
    ...(hostedLocally === undefined ? {} : { hostedLocally }),
  };
}

function normalizeSnapshotResult(
  data: Record<string, unknown>,
  session: string | undefined,
): CaptureSnapshotResult {
  const appBundleId = readOptionalString(data, 'appBundleId');
  const attachedAppBundleId = readOptionalString(data, 'attachedAppBundleId');
  return {
    nodes: readSnapshotNodes(data.nodes),
    ...(typeof data.truncated === 'boolean' ? { truncated: data.truncated } : {}),
    appName: readOptionalString(data, 'appName'),
    appBundleId,
    ...(attachedAppBundleId ? { attachedAppBundleId } : {}),
    ...optionalSnapshotResponseFields(data),
    identifiers: {
      session,
      appId: appBundleId,
      appBundleId,
    },
  };
}

function optionalSnapshotResponseFields(
  data: Record<string, unknown>,
): Partial<
  Pick<
    CaptureSnapshotResult,
    | 'androidSnapshot'
    | 'unchanged'
    | 'visibility'
    | 'keyboard'
    | 'keyboardEnterServed'
    | 'keyboardDismissServed'
    | 'viewport'
    | 'presentedSurface'
    | 'postGestureOutcome'
    | 'warnings'
    | 'snapshotQuality'
    | 'snapshotDiagnostics'
    | 'fallbackScreenshotPath'
    | 'refsGeneration'
    | 'coordinates'
  >
> {
  const visibility = asOptionalRecord(data.visibility);
  const unchanged = asOptionalRecord(data.unchanged);
  const keyboard = readSnapshotKeyboardBandFact(data.keyboard);
  const viewport = readSnapshotViewportSize(data.viewport);
  const snapshotDiagnostics = readSnapshotDiagnosticsSummary(data.snapshotDiagnostics);
  const presentedSurface = readPresentedSurfaceFact(data);
  const postGestureOutcome = readPostGestureOutcome(data.postGestureOutcome);
  const { scriptDeliveryFailure } = readScriptDeliveryDisclosure(data);
  const coordinates = readResponseCoordinates(data.coordinates);
  return {
    ...(coordinates ? { coordinates } : {}),
    ...(keyboard ? { keyboard } : {}),
    ...(data.keyboardEnterServed === true ? { keyboardEnterServed: true as const } : {}),
    ...(data.keyboardDismissServed === true ? { keyboardDismissServed: true as const } : {}),
    ...(viewport ? { viewport } : {}),
    ...(presentedSurface ? { presentedSurface } : {}),
    ...(postGestureOutcome ? { postGestureOutcome } : {}),
    ...(visibility ? { visibility: visibility as CaptureSnapshotResult['visibility'] } : {}),
    ...readSerializedSnapshotCaptureAnnotations(data),
    ...(unchanged ? { unchanged: unchanged as CaptureSnapshotResult['unchanged'] } : {}),
    ...(snapshotDiagnostics ? { snapshotDiagnostics } : {}),
    // `readSerializedSnapshotCaptureAnnotations` above already reads this response's `warnings`, so
    // only the typed field needs adding here.
    ...(scriptDeliveryFailure === undefined ? {} : { scriptDeliveryFailure }),
    ...(typeof data.fallbackScreenshotPath === 'string'
      ? { fallbackScreenshotPath: data.fallbackScreenshotPath }
      : {}),
    // ADR 0014: keep the response-level ref-frame generation on Node.js results
    // so callers can pin refs (`@e12-s<refsGeneration>`) before a mutation.
    ...(typeof data.refsGeneration === 'number' ? { refsGeneration: data.refsGeneration } : {}),
  };
}

function readDaemonLifecycle(value: unknown): DaemonLifecycle | undefined {
  if (value === undefined || value === 'attach') return value;
  throw new AppError(
    'INVALID_ARGS',
    value === 'managed'
      ? "daemonLifecycle must be 'attach'. The 'managed' lifecycle was removed in 0.22."
      : "daemonLifecycle must be 'attach'.",
    {
      daemonLifecycle: value,
      hint: "Drop daemonLifecycle, or set it to 'attach'. To start or replace a detached daemon, call ensureDaemon({ stateDir }).",
    },
  );
}

/**
 * Validates a pin on one daemon instance where a client config is read, so a malformed pin cannot
 * become a request that silently addresses a different instance.
 *
 * `processStartTime` is required rather than optional: a pin that names only a pid cannot tell a
 * process lifetime from the process that recycled its number, which is the mistake the pin exists to
 * refuse.
 */
function readDaemonBinding(value: unknown): DaemonBinding | undefined {
  if (value === undefined) return undefined;
  const record =
    typeof value === 'object' && value !== null ? (value as Partial<DaemonBinding>) : undefined;
  const token = record?.token;
  if (typeof token !== 'string' || token.length === 0) throw daemonBindingFieldError('token');
  const pid = record?.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    throw daemonBindingFieldError('pid');
  }
  const processStartTime = record?.processStartTime;
  if (typeof processStartTime !== 'string' || processStartTime.trim().length === 0) {
    throw daemonBindingFieldError('processStartTime');
  }
  return { token, pid, processStartTime };
}

function daemonBindingFieldError(field: keyof DaemonBinding): AppError {
  return new AppError('INVALID_ARGS', `daemonBinding is missing or invalid: ${field}.`, {
    // A pin is a bearer credential, and this detail is echoed by `--json` and by any diagnostics an
    // embedder writes, so the refusal names the field that failed and never a value.
    daemonBindingField: field,
    hint: 'Use the `clientConfig.daemonBinding` a host returned; a pin built by hand needs the daemon token and the pid and process start time its record published.',
  });
}

function mergeClientOptions(
  config: AgentDeviceClientConfig,
  options: InternalRequestOptions,
): InternalRequestOptions {
  return { ...config, ...options };
}

function optionalCoordinates(
  data: Record<string, unknown>,
): Partial<Record<'coordinates', ResponseCoordinates>> {
  const coordinates = readResponseCoordinates(data.coordinates);
  return coordinates ? { coordinates } : {};
}
