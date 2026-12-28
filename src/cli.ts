import { readDiagnosticFlags, usage } from './cli/parser/args.ts';
import {
  asAppError,
  AppError,
  normalizeError,
  type NormalizedError,
} from '@agent-device/kernel/errors';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { withCommandHost } from '@agent-device/host-kit/command';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { exitAfterFlush, writeStderr, writeStdout } from './cli/process-exit.ts';
import { readVersion } from '@agent-device/host-kit/version';
import { pathToFileURL } from 'node:url';
import { createEnsuredDaemonTransport, resolveRunTransport } from '@agent-device/daemon-client';
import fs from 'node:fs';
import type { ReplayTestReporterRuntime } from './cli/replay-test/reporting.ts';
import type { CommandProgressState } from '@agent-device/command-output';
import { createCommandProgressState } from './commands/command-progress.ts';
import { createAgentDeviceClient } from '@agent-device/client';
import type { BatchStep, LeaseDevice } from '@agent-device/contracts/client';
import { tryRunClientBackedCommand } from './cli/commands/router.ts';
import type { PrepareBuildReceipt } from './cli/commands/build.ts';
import type { ClientCommandParams } from './cli/commands/router-types.ts';
import { runAgentCdpCommand } from './cli/commands/agent-cdp.ts';
import {
  applyDefaultPlatformBinding,
  type DevicePin,
  readCliBatchStepsJson,
  resolveBindingSettings,
} from '@agent-device/command-surface';
import {
  createRequestId,
  emitDiagnostic,
  flushDiagnosticsToSessionFile,
  getDiagnosticsMeta,
  registerDiagnosticSensitiveValue,
  withDiagnosticsScope,
  updateDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import type { CommandConnection } from './cli/connection/command-connection.ts';
import { maybeRunUpgradeNotifier } from './cli/update-check.ts';
import { remoteSessionRequiredError } from '@agent-device/contracts/lease-scope';
import {
  buildRemoteConnectionRequestMetadata,
  type RemoteConnectionState,
  type CloudSessionBinding,
  type RemoteConnectionRequestMetadata,
} from '@agent-device/remote/remote-connection-state';
import type { FlagKey } from '@agent-device/command-registry/flag-types';
import type { CliFlags, InternalClientConfig } from '@agent-device/contracts/command';
import type { SessionRuntimeHints } from '@agent-device/kernel/contracts';
import { isKnownCliCommandName } from '@agent-device/command-registry/catalog';
import {
  hasExplicitMetroRuntimeOverrides,
  resolveCliOptions,
  runsOnRemoteConnection,
  shouldMaterializeRemoteConnection,
  shouldResolveRemoteAuth,
} from './cli/resolve-cli-options.ts';
import type * as LeaseAdmission from './cli/commands/connection-lease-admission.ts';

type CliDeps = Parameters<typeof resolveRunTransport>[0];

type CliDaemonTransport = ReturnType<typeof resolveRunTransport>;

const printHumanError = async (
  ...args: Parameters<typeof import('./cli/failure-output.ts').printHumanError>
): Promise<void> => (await import('./cli/failure-output.ts')).printHumanError(...args);

const printJson = (
  result: { success: true; data?: unknown } | { success: false; error: NormalizedError },
): Promise<void> =>
  import('./commands/output/json.ts').then(({ printJson: write }) => write(result));

const DEFAULT_CLI_DEPS: CliDeps = {
  sendToDaemon: createEnsuredDaemonTransport({ onReplaced: writeDaemonReplacedNotice }),
  transportForHost: (host, admit) =>
    createEnsuredDaemonTransport({ host, admit, onReplaced: writeDaemonReplacedNotice }),
};

function writeDaemonReplacedNotice(replaced: {
  stateDir: string;
  previous: { pid: number; version?: string };
  reason: 'incompatible' | 'unreachable';
}): void {
  const { stateDir, previous, reason } = replaced;
  const identity = previous.version
    ? `pid ${previous.pid}, v${previous.version}`
    : `pid ${previous.pid}`;
  writeStderr(
    reason === 'unreachable'
      ? `Replaced unreachable daemon (${identity}) in ${stateDir}.\n`
      : `Replaced idle daemon (${identity}) in ${stateDir}: it did not match this client.\n`,
  );
}

export async function runCli(
  argv: string[],
  deps: CliDeps = DEFAULT_CLI_DEPS,
  host: HostEnvironment = captureHostEnvironment(process),
): Promise<void> {
  // One invocation prepares each plugin home once, whichever route or transport asks first.
  const { withPluginPreparation } = await import('@agent-device/plugins/plugin-sync');
  await withCommandHost(
    { host, requestEnv: undefined },
    async () => await withPluginPreparation(() => runCliOnHost(argv, deps, host)),
  );
}

async function runCliOnHost(argv: string[], deps: CliDeps, host: HostEnvironment): Promise<void> {
  // One transport per run: its ensure-once state is shared by the materialization client and the
  // command client, so a run ensures the daemon once.
  const requestId = createRequestId();
  const version = readVersion();
  const { command: rawCommand, providedFlags } = readDiagnosticFlags(argv);
  const debugEnabled = isParsedDebugRequested(rawCommand ?? '', providedFlags);
  const jsonRequested = providedFlags.some(({ key }) => key === 'json');
  // Best-effort session guess used only for pre-parse diagnostics scope.
  // After parse succeeds, request dispatch uses parsed flags/session resolution.
  const sessionGuess = guessSessionFromArgv(argv) ?? host.env.AGENT_DEVICE_SESSION ?? 'default';

  await withDiagnosticsScope(
    {
      session: sessionGuess,
      requestId,
      debug: debugEnabled,
    },
    async () => {
      // A provider this route cannot supply is refused here: before this run resolves an option that
      // can carry a credential, and before any credential value is registered for redaction.
      const { runConnectPreflight } = await import('./cli/connect-preflight.ts');
      if (await runConnectPreflight(argv, host, { jsonRequested, debugEnabled })) return;
      const { parsed, command, positionals } = await parseCliInputOrExit(argv, {
        host,
        version,
        jsonRequested,
        debugEnabled,
      });
      // Only a parsed command enters the diagnostic scope; argv[0] may be a rejected value.
      updateDiagnosticsScope({ command });
      // Before provider admission, router installation, booking or any daemon launch.
      const { commandSyncsPlugins } = await import('@agent-device/command-registry/registry');
      if (commandSyncsPlugins(command))
        await (
          await import('@agent-device/plugins/plugin-sync')
        ).prepareInstalledPlugins(host, { core: version });
      if (parsed.flags.appUrl) registerDiagnosticSensitiveValue(parsed.flags.appUrl);
      const debugOutputEnabled = isParsedDebugRequested(command, parsed.providedFlags);
      const base = { host, command, positionals, requestId, debugOutputEnabled };
      const runCommand = async (ctx: CliRunContext): Promise<void> => {
        if (ctx.effectiveFlags.daemonAuthToken)
          registerDiagnosticSensitiveValue(ctx.effectiveFlags.daemonAuthToken);
        if (isBuildPreview(command, parsed.flags)) {
          const { previewBuild } = await import('./cli/commands/build.ts');
          return await previewBuild(host, parsed.flags);
        }
        if (command === 'react-devtools') {
          if (ctx.cloudSession) {
            throw new AppError('INVALID_ARGS', 'This command is unavailable on a cloud session.');
          }
          await exitAfterFlush(await runReactDevtoolsCli(ctx));
          return;
        }
        if (command === 'web') {
          const { runWebCommand } = await import('./cli/commands/web.ts');
          await exitAfterFlush(
            await runWebCommand(positionals, {
              flags: ctx.effectiveFlags,
              stateDir: ctx.daemonPaths.baseDir,
              host,
            }),
          );
          return;
        }
        maybeRunUpgradeNotifier({
          command,
          currentVersion: version,
          stateDir: ctx.daemonPaths.baseDir,
          flags: ctx.effectiveFlags,
        });
        await applySavedCloudAttachment(ctx);
        let transport = resolveRunTransport(deps, ctx.host, ctx.admitConnection);
        if (ctx.cloudAttachmentToken || ctx.effectiveFlags.daemonAuthToken) {
          const { protectConnectionTransport } =
            await import('./cli/connection/cloud-attachment.ts');
          transport = await protectConnectionTransport(ctx, transport);
        }
        await resolveRemoteContext(ctx, transport);
        if (ctx.effectiveFlags.daemonAuthToken)
          registerDiagnosticSensitiveValue(ctx.effectiveFlags.daemonAuthToken);
        if (command === 'cdp') {
          await exitAfterFlush(await runAgentCdpCli(ctx, positionals));
          return;
        }
        ctx.stopLogTail = maybeStartDaemonLogTail(ctx);
        const replayTestReporterRuntime = await createReplayReporterForTest(ctx);
        const commandProgress = createCommandProgressState();
        const { dispatchWithLeaseAdmission } =
          await import('./cli/commands/connection-lease-admission.ts');
        const { createCliDaemonTransport, createClientDaemonTransport } =
          await import('./cli/cli-daemon-transport.ts');
        await dispatchWithLeaseAdmission(ctx.leaseAdmission?.checked, transport, {
          rematerialize: async (check) => await resolveRemoteContext(ctx, transport, check),
          dispatch: async (send) => {
            const client = createAgentDeviceClient(buildClientConfig(ctx), {
              host: ctx.host,
              devicePin: ctx.devicePin,
              transport: createCliDaemonTransport({
                host: ctx.host,
                command,
                flags: ctx.effectiveFlags,
                replayTestReporterRuntime,
                commandProgress,
                transport: send,
                cloudGeneration: ctx.cloudSession?.generation,
                cloudLocation: { stateDir: ctx.daemonPaths.baseDir, session: ctx.sessionName },
              }),
            });
            if (command === 'build') {
              const { sendBuild } = await import('./cli/commands/build.ts');
              const { stateDir, remoteConfig, daemonBaseUrl } = parsed.flags;
              return await sendBuild(
                host,
                { ...ctx.effectiveFlags, stateDir, remoteConfig, daemonBaseUrl },
                client,
                ctx,
                ctx.cloudSession && (ctx.leaseAdmission?.flagsBefore ?? ctx.effectiveFlags),
              );
            }
            await dispatchCliCommand(ctx, client, replayTestReporterRuntime, commandProgress, {
              clientFor: (config, clientHost, attachment) => {
                const raw = resolveRunTransport(deps, clientHost);
                // A hosted attachment's replies must not echo its credential, as for commands.
                const guarded = attachment
                  ? import('./cli/connection/cloud-attachment.ts').then((module) =>
                      module.protectConnectionTransport(
                        {
                          command: ctx.command,
                          effectiveFlags: { daemonAuthToken: attachment.token },
                          cloudSession: attachment.cloudSession,
                          cloudAttachmentToken: attachment.token,
                          daemonPaths: ctx.daemonPaths,
                        },
                        raw,
                      ),
                    )
                  : Promise.resolve(raw);
                return createAgentDeviceClient(config, {
                  host: clientHost,
                  transport: createClientDaemonTransport(async (request, options) =>
                    (await guarded)(request, options),
                  ),
                });
              },
            });
          },
        });
        ctx.stopLogTail?.();
        await ctx.afterBuild?.();
      };
      if (parsed.flags.disconnectAll) {
        const { disconnectAll } = await import('./cli/commands/disconnect-all.ts');
        return await disconnectAll(host, parsed.flags, async (flags, onDisconnected) => {
          const run = { ...base, requestId: createRequestId() };
          const ctx = await resolveRunContextOrExit({ ...parsed, flags }, run);
          await runCommand({ ...ctx, onDisconnected });
        });
      }
      const ctx = await resolveRunContextOrExit(parsed, base);
      try {
        await runCommand(ctx);
      } catch (error) {
        await handleRunCliFailure(error, ctx);
      } finally {
        ctx.stopLogTail?.();
        await ctx.pendingReadinessReceipt;
      }
    },
  );
}

type ParsedCliInput = {
  parsed: ReturnType<typeof resolveCliOptions>;
  command: string;
  positionals: string[];
};

async function parseCliInputOrExit(
  argv: string[],
  options: {
    host: HostEnvironment;
    version: string;
    jsonRequested: boolean;
    debugEnabled: boolean;
  },
): Promise<ParsedCliInput> {
  let parsed: ReturnType<typeof resolveCliOptions>;
  try {
    parsed = resolveCliOptions(argv, { cwd: options.host.cwd, env: options.host.env });
  } catch (error) {
    return await exitOnParseFailure(error, argv, options);
  }

  for (const warning of parsed.warnings) {
    writeStderr(`Warning: ${warning}\n`);
  }

  if (parsed.flags.version) {
    writeStdout(`${options.version}\n`);
    return exitAfterFlush(0);
  }

  const isHelpAlias = parsed.command === 'help';
  const isHelpFlag = parsed.flags.help;
  if (isHelpAlias || isHelpFlag) {
    return await (await import('./cli/help-output.ts')).exitAfterHelp(parsed, isHelpAlias);
  }

  if (!parsed.command) {
    writeStdout(`${await usage()}\n`);
    return exitAfterFlush(1);
  }

  // The process entry starts the MCP server only for a bare `mcp`; anything that reaches here
  // carried flags the server would silently ignore.
  if (parsed.command === 'mcp') {
    return await exitOnParseFailure(
      new AppError(
        'INVALID_ARGS',
        'mcp accepts no flags or arguments other than --structured, --help, and --version.',
        {
          hint: 'Run agent-device mcp or agent-device mcp --structured. Configure the server with AGENT_DEVICE_* environment variables or AGENT_DEVICE_CONFIG.',
        },
      ),
      argv,
      options,
    );
  }

  return { parsed, command: parsed.command, positionals: parsed.positionals };
}

async function exitOnParseFailure(
  error: unknown,
  argv: string[],
  options: { jsonRequested: boolean; debugEnabled: boolean },
): Promise<never> {
  const { exitBeforeCommand } = await import('./cli/pre-command-failure.ts');
  return await exitBeforeCommand(error, argv, options, 'cli_parse_failed');
}

type CliRunContext = {
  host: HostEnvironment;
  command: string;
  positionals: string[];
  requestId: string;
  debugOutputEnabled: boolean;
  binding: ReturnType<typeof resolveBindingSettings>;
  // Flags after platform binding but before connection-default merge; batch
  // step inheritance keys off this pre-merge view.
  flags: CliFlags;
  daemonPaths: ReturnType<typeof resolveDaemonPaths>;
  sessionName: string;
  hadConnectionDefaults: boolean;
  claimedConnection?: RemoteConnectionState | null;
  claimedCloudGeneration?: string;
  commandConnection: CommandConnection | null;
  cloudSession?: CloudSessionBinding;
  pendingReadinessReceipt?: Promise<unknown>;
  prepareBuildReceipt?: PrepareBuildReceipt;
  afterBuild?: () => Promise<void>;
  cloudAttachmentToken?: string;
  cloudDaemonStateDir?: string;
  hostedLease?: import('./cli/commands/connection-lease-policy.ts').HostedConnectionLease;
  admitConnection?: Parameters<typeof resolveRunTransport>[2];
  explicitFlagKeys: Set<FlagKey>;
  effectiveFlags: CliFlags;
  resolvedRuntime: SessionRuntimeHints | undefined;
  connectionMetadata: RemoteConnectionRequestMetadata | undefined;
  /** The device a proxy backend granted for the lease's device spec; `open` reports it. */
  leaseDevice?: LeaseDevice;
  /** The flags before materialization, and the reused lease that the command's admission checks. */
  leaseAdmission?: { flagsBefore: CliFlags; checked?: LeaseAdmission.AdmissionCheckedLease };
  parsedBatchSteps: BatchStep[] | undefined;
  devicePin: DevicePin | undefined;
  stopLogTail?: (() => void) | null;
  onDisconnected?: ClientCommandParams['onDisconnected'];
};

function isBuildPreview(command: string, flags: CliFlags) {
  return command === 'build' && !flags.sendSource;
}

function readsConnectionDefaults(command: string) {
  return command !== 'connect' && command !== 'connection';
}

async function resolveRunContextOrExit(
  parsed: ReturnType<typeof resolveCliOptions>,
  base: Pick<
    CliRunContext,
    'host' | 'command' | 'positionals' | 'requestId' | 'debugOutputEnabled'
  >,
): Promise<CliRunContext> {
  const explicitFlagKeys = new Set(parsed.providedFlags.map((entry) => entry.key));
  try {
    const { resolveCommandConnection, selectCommandSession } =
      await import('./cli/connection/command-connection.ts');
    const usesSessions =
      !isBuildPreview(base.command, parsed.flags) && runsOnRemoteConnection(base.command);
    const session = selectCommandSession({
      ...base,
      flags: parsed.flags,
      takesSession: usesSessions,
    });
    const binding = resolveBindingSettings({
      env: base.host.env,
      policyOverrides: parsed.flags,
      configuredPlatform: parsed.flags.platform,
      configuredSession: session.flags.session,
    });
    const { bindRunPlatform } = await import('./cli/run-platform-binding.ts');
    const flags = bindRunPlatform(session.flags, base.command, base.host, binding);
    if (base.command === 'connect' && flags.remoteConfig) {
      const { admitConnectProfileWithDiagnostics } = await import('./cli/connect-preflight.ts');
      await admitConnectProfileWithDiagnostics(
        parsed.remoteConfigLeaseProvider,
        flags.daemonBaseUrl,
        base.host,
      );
    }
    // A leased remote config, or a connect without one (it always leases through a provider), needs
    // an explicit session before anything is resolved or leased (#3931).
    const leasedRemoteConfig = parsed.remoteConfigLeaseProvider && usesSessions;
    const leasedConnect = base.command === 'connect' && !flags.remoteConfig;
    if (flags.session === undefined && (leasedRemoteConfig || leasedConnect)) {
      throw remoteSessionRequiredError(parsed.remoteConfigLeaseProvider);
    }
    const { daemonPaths, effectiveFlags, defaults, connection } = resolveCommandConnection({
      host: base.host,
      session,
      flags,
      explicitFlagKeys,
      readDefaults: usesSessions && readsConnectionDefaults(base.command),
      materializes: usesSessions && shouldMaterializeRemoteConnection(base.command),
      command: base.command,
    });
    const cloud = await import('./cli/connection/active-connection.ts');
    const cloudSession = defaults?.cloudSession;
    const admitConnection = await cloud.resolveCloudAdmission({
      releaseProxyFrontLease: (state, attachment) =>
        import('./cli/connection/proxy-front-release.ts').then((module) =>
          module.releaseExpiredProxyFrontLease(base.host, state, attachment),
        ),
      command: base.command,
      usesSessions,
      forget: effectiveFlags.forget,
      stateDir: daemonPaths.baseDir,
      host: base.host,
      session: cloud.pickAdmissionSession(defaults, effectiveFlags.session, flags.session),
      binding: cloudSession,
      remoteConfig: effectiveFlags.remoteConfig,
      remoteRoute: [
        defaults,
        effectiveFlags.daemonBaseUrl,
        base.host.env.AGENT_DEVICE_DAEMON_BASE_URL,
      ].some(Boolean),
    });
    return {
      ...base,
      binding,
      cloudSession,
      admitConnection,
      flags,
      daemonPaths,
      sessionName: flags.session ?? 'default',
      hadConnectionDefaults: defaults !== null,
      claimedConnection: defaults?.claimed,
      claimedCloudGeneration: session.claimedCloudGeneration,
      commandConnection: connection,
      explicitFlagKeys,
      effectiveFlags,
      resolvedRuntime: defaults?.runtime,
      connectionMetadata: defaults?.connection,
      parsedBatchSteps: undefined,
      devicePin: parsed.devicePin,
    };
  } catch (error) {
    if (parsed.flags.disconnectAll) throw error;
    const appErr = asAppError(error);
    const normalized = normalizeError(appErr, {
      diagnosticId: getDiagnosticsMeta().diagnosticId,
      logPath: flushDiagnosticsToSessionFile({ force: true })?.path,
    });
    if (parsed.flags.json) {
      await printJson({ success: false, error: normalized });
    } else {
      await printHumanError(normalized, {
        debugTier: base.debugOutputEnabled,
        command: parsed.command,
      });
    }
    return exitAfterFlush(1);
  }
}

async function runAgentCdpCli(ctx: CliRunContext, positionals: string[]): Promise<number> {
  if (ctx.cloudSession) {
    throw new AppError('INVALID_ARGS', 'This command is unavailable on a cloud session.');
  }
  return await runAgentCdpCommand(positionals, {
    flags: ctx.effectiveFlags,
    runtime: ctx.resolvedRuntime,
    appServer: {
      stateDir: ctx.daemonPaths.baseDir,
      session: ctx.effectiveFlags.session ?? ctx.sessionName,
      host: ctx.host,
    },
    cwd: ctx.host.cwd,
    env: ctx.host.env,
  });
}

async function runReactDevtoolsCli(ctx: CliRunContext): Promise<number> {
  const { runReactDevtoolsCommand } = await import('./cli/commands/react-devtools.ts');
  return await runReactDevtoolsCommand(ctx.positionals, {
    flags: ctx.effectiveFlags,
    stateDir: ctx.daemonPaths.baseDir,
    session: ctx.effectiveFlags.session ?? ctx.sessionName,
    host: ctx.host,
  });
}

async function applySavedCloudAttachment(ctx: CliRunContext): Promise<void> {
  const session = ctx.cloudSession;
  if (!session || ctx.command === 'disconnect' || ctx.command === 'auth') return;
  if (ctx.command === 'build' && ctx.effectiveFlags.iosSimulatorDeviceSet) {
    const { VERIFICATION } = await import('./cli/commands/build-reasons.ts');
    throw new AppError(
      'INVALID_ARGS',
      'A cloud booking cannot select a local --ios-simulator-device-set.',
      VERIFICATION.device,
    );
  }
  const { bindCloudAttachment } = await import('./cli/connection/cloud-attachment.ts');
  const location = { stateDir: ctx.daemonPaths.baseDir, session: ctx.sessionName };
  const attachment = await bindCloudAttachment({
    host: ctx.host,
    flags: ctx.effectiveFlags,
    location,
    session,
  });
  const { host, command } = ctx;
  const prepare: PrepareBuildReceipt = async () => {
    const receipts = await import('./cli/connection/cloud-receipts.ts')
      .then(({ startSessionReceipts }) =>
        startSessionReceipts(host, location, session, command === 'build'),
      )
      .catch(() => undefined);
    ctx.pendingReadinessReceipt = receipts?.readiness;
    const send = await receipts?.build;
    if (send)
      return (receipt) => {
        ctx.afterBuild = () => send(receipt);
      };
  };
  if (command === 'build') ctx.prepareBuildReceipt = prepare;
  else await prepare();
  ctx.host = attachment.host;
  ctx.cloudAttachmentToken = attachment.token;
  ctx.cloudDaemonStateDir = attachment.daemonStateDir;
  ctx.hostedLease = attachment.hostedLease;
  ctx.effectiveFlags = attachment.flags;
  if (session.transport === 'agent-device-daemon' && !attachment.proxyFront) {
    ctx.connectionMetadata = undefined;
    ctx.commandConnection = null;
  }
}

async function resolveRemoteContext(
  ctx: CliRunContext,
  transport: CliDaemonTransport,
  check?: LeaseAdmission.ReusedLeaseCheck,
): Promise<void> {
  if (ctx.command === 'batch') {
    if (ctx.positionals.length > 0) {
      throw new AppError('INVALID_ARGS', 'batch does not accept positional arguments.');
    }
    ctx.parsedBatchSteps = readBatchSteps(ctx.flags);
  }

  const remote = ctx.commandConnection
    ? await import('./cli/commands/connection-runtime.ts')
    : undefined;
  const selection =
    remote && ctx.commandConnection
      ? await remote.selectRemoteConnectionForCommand(
          ctx.commandConnection,
          ctx.effectiveFlags,
          ctx.host,
        )
      : undefined;
  if (selection) {
    ctx.connectionMetadata = buildRemoteConnectionRequestMetadata(selection.state);
  }

  if (!check && !ctx.cloudSession && shouldResolveRemoteAuth(ctx.command)) {
    const { resolveConnectionAuthFlags } = await import('./cli/connection/active-connection.ts');
    ctx.effectiveFlags = await resolveConnectionAuthFlags({
      command: ctx.command,
      positionals: ctx.positionals,
      flags: ctx.effectiveFlags,
      host: ctx.host,
      location: { stateDir: ctx.daemonPaths.baseDir, session: ctx.sessionName },
    });
  }

  if (remote && selection) {
    ctx.effectiveFlags = (ctx.leaseAdmission ??= { flagsBefore: ctx.effectiveFlags }).flagsBefore;
    const { createClientDaemonTransport } = await import('./cli/cli-daemon-transport.ts');
    // Lease allocate and heartbeat calls act on the remote before the command, so they go
    // health-first with the instance fences, never on the checked route.
    const materializationClient = createAgentDeviceClient(
      { ...buildClientConfig(ctx), daemonRpc: undefined },
      {
        host: ctx.host,
        devicePin: ctx.devicePin,
        transport: createClientDaemonTransport(transport),
      },
    );
    const materialized = await remote.materializeRemoteConnectionForCommand({
      selection,
      host: ctx.host,
      command: ctx.command,
      flags: ctx.effectiveFlags,
      client: materializationClient,
      runtime: ctx.resolvedRuntime,
      positionals: ctx.positionals,
      batchSteps: ctx.parsedBatchSteps,
      forceRuntimePrepare: hasExplicitMetroRuntimeOverrides(ctx.explicitFlagKeys),
      reusedLeaseCheck: check ?? { byAdmission: true },
      cloudGeneration: ctx.cloudSession?.generation,
      hostedLease: ctx.hostedLease,
    });
    ctx.leaseAdmission.checked = materialized.admissionCheckedLease;
    ctx.effectiveFlags = materialized.flags;
    ctx.resolvedRuntime = materialized.runtime;
    ctx.connectionMetadata = materialized.connection;
    ctx.leaseDevice = materialized.leaseDevice;
  }
  if (
    shouldWarnOpenMayMissRemoteRuntime({
      command: ctx.command,
      flags: ctx.effectiveFlags,
      runtime: ctx.resolvedRuntime,
      explicitFlagKeys: ctx.explicitFlagKeys,
      hadConnectionDefaults: ctx.hadConnectionDefaults,
    })
  ) {
    writeStderr(
      'Warning: open is using explicit remote daemon or tenant flags without saved Metro runtime hints. React Native apps may launch without bundle/runtime hints; prefer connect --remote-config <path> first or pass --remote-config <path> on this command.\n',
    );
  }
}

function buildClientConfig(ctx: CliRunContext): InternalClientConfig {
  const currentFlags = ctx.effectiveFlags;
  const connection = ctx.connectionMetadata;
  return {
    session: currentFlags.session,
    requestId: ctx.requestId,
    stateDir: ctx.cloudDaemonStateDir ?? currentFlags.stateDir,
    daemonBaseUrl: currentFlags.daemonBaseUrl,
    daemonAuthToken: currentFlags.daemonAuthToken,
    daemonTransport: currentFlags.daemonTransport,
    daemonServerMode: currentFlags.daemonServerMode,
    daemonRpc: currentFlags.daemonRpc,
    daemonRpcTarget: currentFlags.daemonRpcTarget,
    tenant: currentFlags.tenant,
    sessionIsolation: currentFlags.sessionIsolation,
    runId: currentFlags.runId,
    leaseId: currentFlags.leaseId,
    leaseBackend: currentFlags.leaseBackend,
    leaseTtlMs: ctx.leaseAdmission?.checked?.leaseTtlMs,
    leaseProvider: connection?.leaseProvider,
    clientId: connection?.clientId,
    deviceKey: connection?.deviceKey,
    providerApp: currentFlags.providerApp,
    providerOsVersion: currentFlags.providerOsVersion,
    providerDeviceType: currentFlags.providerDeviceType,
    providerProject: currentFlags.providerProject,
    providerBuild: currentFlags.providerBuild,
    providerSessionName: currentFlags.providerSessionName,
    providerDeviceOrientation: currentFlags.providerDeviceOrientation,
    providerGeoLocation: currentFlags.providerGeoLocation,
    providerTimezone: currentFlags.providerTimezone,
    providerAppiumVersion: currentFlags.providerAppiumVersion,
    providerLanguage: currentFlags.providerLanguage,
    providerLocale: currentFlags.providerLocale,
    providerNetworkProfile: currentFlags.providerNetworkProfile,
    providerCustomNetwork: currentFlags.providerCustomNetwork,
    providerNoResignApp: currentFlags.providerNoResignApp,
    providerNetworkLogs: currentFlags.providerNetworkLogs,
    providerNetworkHosts: currentFlags.providerNetworkHosts,
    providerEgressHosts: currentFlags.providerEgressHosts,
    awsProjectArn: currentFlags.awsProjectArn,
    awsDeviceArn: currentFlags.awsDeviceArn,
    awsAppArn: currentFlags.awsAppArn,
    awsRegion: currentFlags.awsRegion,
    awsInteractionMode: currentFlags.awsInteractionMode,
    runtime: ctx.resolvedRuntime,
    lockPolicy: ctx.binding.lockPolicy,
    lockPlatform: ctx.binding.defaultPlatform,
    cwd: ctx.host.cwd,
    debug: ctx.debugOutputEnabled,
    cost: currentFlags.cost,
    responseLevel: currentFlags.responseLevel,
  };
}

function maybeStartDaemonLogTail(ctx: CliRunContext): (() => void) | null {
  const { daemonBaseUrl, json } = ctx.effectiveFlags;
  const stateDir = ctx.cloudDaemonStateDir ?? ctx.daemonPaths.baseDir;
  return ctx.debugOutputEnabled && !json && !daemonBaseUrl && !ctx.onDisconnected
    ? startDaemonLogTail(resolveDaemonPaths(stateDir).logPath)
    : null;
}

async function createReplayReporterForTest(
  ctx: CliRunContext,
): Promise<ReplayTestReporterRuntime | undefined> {
  if (ctx.command !== 'test') return undefined;
  // Lazy: the replay test reporter is only needed by `test`, and its
  // static import would put the reporting runtime on every command's path.
  const { createReplayTestReporterRuntime } = await import('./cli/replay-test/reporting.ts');
  return createReplayTestReporterRuntime({
    debug: ctx.debugOutputEnabled,
    verbose: ctx.effectiveFlags.verbose,
    json: ctx.effectiveFlags.json,
    reporter: ctx.effectiveFlags.reporter,
    reportJunit: ctx.effectiveFlags.reportJunit,
  });
}

async function dispatchCliCommand(
  ctx: CliRunContext,
  client: ReturnType<typeof createAgentDeviceClient>,
  replayTestReporterRuntime: ReplayTestReporterRuntime | undefined,
  commandProgress: CommandProgressState,
  clients: { clientFor: NonNullable<ClientCommandParams['clientFor']> },
): Promise<void> {
  const { command, positionals, effectiveFlags } = ctx;
  if (command === 'batch') {
    if (!ctx.parsedBatchSteps) {
      throw new AppError('INVALID_ARGS', 'batch requires --steps or --steps-file.');
    }
    const batchSteps = ctx.parsedBatchSteps.map((step, _index) => ({
      ...step,
      input:
        ctx.binding.lockPolicy && ctx.flags.platform === undefined
          ? { ...step.input }
          : applyDefaultPlatformBinding(step.input, {
              env: ctx.host.env,
              policyOverrides: effectiveFlags,
              configuredPlatform: effectiveFlags.platform,
              configuredSession: effectiveFlags.session,
              inheritedPlatform: effectiveFlags.platform,
            }),
    }));
    if (
      await tryRunClientBackedCommand({
        host: ctx.host,
        command,
        positionals,
        flags: { ...effectiveFlags, batchSteps },
        client,
        debug: ctx.debugOutputEnabled,
        replayTestReporterRuntime,
        commandProgress,
      })
    ) {
      return;
    }
  } else if (command === 'runtime') {
    throw new AppError(
      'INVALID_ARGS',
      'runtime command was removed. Use connect --remote-config <path> for remote runs, or metro prepare --remote-config <path> for inspection.',
    );
  } else if (
    await tryRunClientBackedCommand({
      host: ctx.host,
      command,
      positionals,
      flags: effectiveFlags,
      client,
      debug: ctx.debugOutputEnabled,
      replayTestReporterRuntime,
      commandProgress,
      leaseDevice: ctx.leaseDevice,
      claimedConnection: ctx.claimedConnection,
      claimedCloudGeneration: ctx.claimedCloudGeneration,
      claimedConnectionStateDir: ctx.daemonPaths.baseDir,
      onDisconnected: ctx.onDisconnected,
      clientFor: clients.clientFor,
    })
  ) {
    return;
  }

  throw new AppError('INVALID_ARGS', formatUnhandledCommandMessage(command));
}

async function handleRunCliFailure(err: unknown, ctx: CliRunContext): Promise<void> {
  const appErr = asAppError(err);
  if (ctx.cloudSession) {
    const { withHostedDeviceHint } = await import('./cli/connection/cloud-connection-record.ts');
    withHostedDeviceHint(appErr, ctx.sessionName);
  }
  const normalized = normalizeError(appErr, {
    diagnosticId: getDiagnosticsMeta().diagnosticId,
    logPath: flushDiagnosticsToSessionFile({ force: true })?.path,
  });
  if (ctx.command === 'close' && isDaemonStartupFailure(appErr)) {
    if (ctx.effectiveFlags.json) {
      await printJson({ success: true, data: { closed: 'session', source: 'no-daemon' } });
    }
    return;
  }
  // Stop the live --debug tail first so none of its output lands after the error's
  // closing summary line.
  ctx.stopLogTail?.();
  if (ctx.effectiveFlags.json) {
    await printJson({
      success: false,
      error: normalized,
    });
  } else {
    await printHumanError(normalized, {
      debugTier: ctx.debugOutputEnabled,
      command: ctx.command,
      logTail: ctx.debugOutputEnabled
        ? {
            daemonBaseUrl: ctx.effectiveFlags.daemonBaseUrl,
            daemonPaths: resolveDaemonPaths(ctx.cloudDaemonStateDir ?? ctx.daemonPaths.baseDir),
            record: normalized.diagnosticsRecord,
          }
        : undefined,
    });
  }
  await ctx.afterBuild?.();
  // #1596: a bare `process.exit()` right after these writes can drop them —
  // Node flushes stdout/stderr synchronously only to a file or TTY, and this
  // CLI is commonly piped by whatever is driving it. `exitAfterFlush` waits
  // for the writes above to actually reach the pipe first.
  const { exitCodeForFailure } = await import('./cli/connection/hosted-readiness.ts');
  await exitAfterFlush(exitCodeForFailure(appErr));
}

function formatUnhandledCommandMessage(command: string): string {
  if (isKnownCliCommandName(command)) {
    // Registered-but-unhandled means catalog/dispatch drift — make it visible
    // in telemetry too, not just the thrown message (from #1055).
    emitDiagnostic({
      level: 'error',
      phase: 'cli_known_command_unhandled',
      data: { command },
    });
    return `Command is registered but no CLI handler accepted it: ${command}`;
  }
  return 'Unknown command.';
}

function isParsedDebugRequested(
  command: string,
  providedFlags: Array<{ key: FlagKey; token: string }>,
): boolean {
  return providedFlags.some(
    (entry) =>
      entry.key === 'verbose' &&
      (entry.token === '--debug' || entry.token === '-v' || command !== 'test'),
  );
}

function readBatchSteps(flags: ReturnType<typeof resolveCliOptions>['flags']): BatchStep[] {
  let raw = '';
  if (flags.steps) {
    raw = flags.steps;
  } else if (flags.stepsFile) {
    try {
      raw = fs.readFileSync(flags.stepsFile, 'utf8');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AppError(
        'INVALID_ARGS',
        `Failed to read --steps-file ${flags.stepsFile}: ${message}`,
      );
    }
  }
  return readCliBatchStepsJson(raw);
}

function isDaemonStartupFailure(error: AppError): boolean {
  if (error.code !== 'COMMAND_FAILED') return false;
  if (error.details?.kind === 'daemon_startup_failed') return true;
  if (!error.message.toLowerCase().includes('failed to start daemon')) return false;
  return typeof error.details?.infoPath === 'string' || typeof error.details?.lockPath === 'string';
}

// A command that cannot take a session runs on no remote connection. Reading, authenticating or
// leasing one would act for a session the command cannot name.
function shouldWarnOpenMayMissRemoteRuntime(options: {
  command: string;
  flags: CliFlags;
  runtime?: SessionRuntimeHints;
  explicitFlagKeys: Set<FlagKey>;
  hadConnectionDefaults: boolean;
}): boolean {
  if (options.command !== 'open') return false;
  if (options.runtime) return false;
  if (options.flags.bundleUrl || options.flags.metroHost || options.flags.metroPort) return false;
  if (options.flags.remoteConfig) return false;
  if (options.hadConnectionDefaults) return false;
  return hasExplicitRemoteScopeFlags(options.explicitFlagKeys);
}

function hasExplicitRemoteScopeFlags(explicitFlagKeys: Set<FlagKey>): boolean {
  return (
    explicitFlagKeys.has('daemonBaseUrl') ||
    explicitFlagKeys.has('daemonTransport') ||
    explicitFlagKeys.has('tenant') ||
    explicitFlagKeys.has('sessionIsolation') ||
    explicitFlagKeys.has('runId') ||
    explicitFlagKeys.has('leaseId') ||
    explicitFlagKeys.has('leaseBackend')
  );
}

function guessSessionFromArgv(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token.startsWith('--session=')) {
      const inline = token.slice('--session='.length).trim();
      return inline.length > 0 ? inline : null;
    }
    if (token === '--session') {
      const value = argv[i + 1]?.trim();
      if (value && !value.startsWith('-')) return value;
      return null;
    }
  }
  return null;
}

const isDirectRun = pathToFileURL(process.argv[1] ?? '').href === import.meta.url;
if (isDirectRun) {
  runCli(process.argv.slice(2)).catch(async (error) => {
    const appErr = asAppError(error);
    await printHumanError(normalizeError(appErr), {
      debugTier: true,
      argv: process.argv.slice(2),
    });
    await exitAfterFlush(1);
  });
}

function startDaemonLogTail(logPath: string): (() => void) | null {
  try {
    let offset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
    let stopped = false;
    const interval = setInterval(() => {
      if (stopped) return;
      if (!fs.existsSync(logPath)) return;
      try {
        const stats = fs.statSync(logPath);
        if (stats.size < offset) offset = 0;
        if (stats.size <= offset) return;
        const fd = fs.openSync(logPath, 'r');
        try {
          const buffer = Buffer.alloc(stats.size - offset);
          fs.readSync(fd, buffer, 0, buffer.length, offset);
          offset = stats.size;
          if (buffer.length > 0) {
            writeStdout(buffer.toString('utf8'));
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // Best-effort tailing should not crash CLI flow.
      }
    }, 200);
    return () => {
      stopped = true;
      clearInterval(interval);
    };
  } catch {
    return null;
  }
}
