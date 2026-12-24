import type { DaemonConnection, EnsureDaemonOptions } from '@agent-device/contracts/client';
import type { RecordedDaemonStopOptions } from './daemon-client-stop.ts';
import {
  assertDpCoordinatesCapability,
  assertLeaseAdmissionCapability,
  type DaemonPaths,
} from '@agent-device/daemon-contracts/daemon-resolution';
import type { DaemonStopIdentity } from '@agent-device/daemon-contracts/daemon-registration';
import type { DaemonStopResult } from '@agent-device/daemon-contracts/daemon-stop';
import { AppError } from '@agent-device/kernel/errors';
import type { EnvMap, HostEnvironment } from '@agent-device/kernel/source-value';
import { captureHostEnvironment } from '@agent-device/host-kit/environment';
import {
  createRequestId,
  emitDiagnostic,
  withDiagnosticTimer,
} from '@agent-device/host-kit/diagnostics';
import { INTERNAL_COMMANDS, PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { resolveCommandTimeoutPolicy } from '@agent-device/command-registry/registry';
import { resolveCommandRequestTimeoutMs } from '@agent-device/command-registry/timeout-policy';
import {
  prepareRemoteRequestArtifacts,
  sendRemoteScriptOpen,
  type PreparedRemoteRequest,
} from '@agent-device/remote/daemon-artifacts';
import type { DaemonClientSettings, EnsuredDaemon } from './daemon-client-lifecycle.ts';
import type { EnsuringTransportOptions } from './daemon-client-ensuring.ts';
import {
  createRequestGuard,
  createStartupWaitGuard,
  readRemoteDaemonHealth,
  sendRequest as sendDaemonRequest,
} from './daemon-client-transport.ts';
import { isRemoteDaemon, readRegisteredDaemon, type DaemonInfo } from './daemon-client-metadata.ts';
import type { DaemonCodeIdentity } from '@agent-device/host-kit/code-identity';
import type { DarwinIdentityObserver } from '@agent-device/host-kit/process';
import type {
  ProxyUpstreamDaemon,
  ProxyUpstreamDaemonOptions,
} from './daemon-client-proxy-upstream.ts';
import type {
  DaemonRequest,
  DaemonResponse,
  DaemonTransportOptions,
  DaemonTransport,
} from './daemon-client-request.ts';
import { isProxyLeaseScope, leaseScopeFromRequest } from '@agent-device/contracts/lease-scope';

// Simlock can spend 390s assigning a device. Leave time for its reply within T3's 420s open budget.
const REMOTE_PROXY_LEASE_ALLOCATE_TIMEOUT_MS = 405_000;

export type { DaemonRequest, DaemonResponse, DaemonTransport };
export { readRegisteredDaemon };
export { formatDaemonTakeoverNotice } from './daemon-client-metadata.ts';

/** The released default: a process-level client, which reads the process's own host. */
export async function sendToDaemon(
  req: Omit<DaemonRequest, 'token'>,
  options: DaemonTransportOptions = {},
): Promise<DaemonResponse> {
  return await sendToDaemonOnHost(req, options, captureHostEnvironment(process));
}

/**
 * A transport whose daemon resolution, spawn, policy check and request preparation read `host`.
 * Remote artifact upload still reads the process (`packages/remote`, tracked by #3751).
 */
export function createDaemonTransport(host: HostEnvironment) {
  return async (
    req: Omit<DaemonRequest, 'token'>,
    options: DaemonTransportOptions = {},
  ): Promise<DaemonResponse> => await sendToDaemonOnHost(req, options, host);
}

/** The transport one run uses: host-bound when its deps can build one, else the injected one. */
export function resolveRunTransport(
  deps: {
    sendToDaemon: typeof sendToDaemon;
    transportForHost?: (
      host: HostEnvironment,
      admit?: EnsuringTransportOptions['admit'],
    ) => typeof sendToDaemon;
  },
  host: HostEnvironment,
  admit?: EnsuringTransportOptions['admit'],
): typeof sendToDaemon {
  if (!admit) return deps.transportForHost?.(host) ?? deps.sendToDaemon;
  if (deps.transportForHost) return deps.transportForHost(host, admit);
  return async (req, context) => {
    await admit(async () => {}, 'startup', req);
    const { dispatchDaemonRequest } = await import('./daemon-client-request.ts');
    return await dispatchDaemonRequest(
      (send) => admit(send, 'dispatch', req),
      () => deps.sendToDaemon(req, context),
    );
  };
}

async function sendToDaemonOnHost(
  req: Omit<DaemonRequest, 'token'>,
  options: DaemonTransportOptions,
  host: HostEnvironment,
  ownOneShot = false,
): Promise<DaemonResponse> {
  const {
    resolveClientSettings,
    resolveTimeoutRecovery,
    attachSessionAddressHints,
    createRemoteSendBudget,
  } = await import('./daemon-client-lifecycle.ts');
  const { connectToDaemon } = await import('./daemon-client-attach.ts');
  const requestId = req.meta?.requestId ?? createRequestId();
  const debug = Boolean(req.meta?.debug || req.flags?.verbose);
  // A few internal callers build DaemonRequest directly instead of using the
  // public client flag builder. Defend this transport boundary too: credentials
  // belong in the auth channel, never in serializable request flags.
  const rawFlags = req.flags as
    | (NonNullable<typeof req.flags> & { daemonAuthToken?: string })
    | undefined;
  const { daemonAuthToken: flagAuthToken, ...flags } = rawFlags ?? {};
  const requestWithoutAuthFlag = rawFlags ? { ...req, flags } : req;
  const settings = resolveClientSettings(
    requestWithoutAuthFlag,
    options.authToken ?? flagAuthToken,
    host,
    options.daemonBinding,
    ownOneShot,
    options.leaseCheckedByAdmission,
  );
  const requestTimeoutMs =
    settings.remoteBaseUrl &&
    requestWithoutAuthFlag.command === INTERNAL_COMMANDS.leaseAllocate &&
    isProxyLeaseScope(leaseScopeFromRequest(requestWithoutAuthFlag))
      ? REMOTE_PROXY_LEASE_ALLOCATE_TIMEOUT_MS
      : resolveCommandRequestTimeoutMs(
          resolveCommandTimeoutPolicy(requestWithoutAuthFlag.command),
          requestWithoutAuthFlag,
        );
  // The caller's signal covers every phase of this one request, and the guard turns any phase's
  // cancellation into the typed canceled-request error — so an abort never borrows a timeout's shape.
  const cancellation = createRequestGuard({ signal: options.signal, requestId });
  cancellation.refuseIfAborted();
  let remoteSendBudget = createRemoteSendBudget(settings, requestTimeoutMs);
  const daemon = await cancellation.guard(async () => {
    return await withDiagnosticTimer(
      'daemon_startup',
      async () =>
        await connectToDaemon(settings, {
          budget: remoteSendBudget,
          signal: requestTimeoutMs === undefined ? undefined : options.signal,
          dispatch: options.dispatch,
        }),
      {
        requestId,
        session: req.session,
      },
    );
  });
  const info = daemon.info;
  // Read from the `/health` gate this request already passed, so the check adds no round trip.
  if (options.leaseCheckedByAdmission) assertLeaseAdmissionCapability(info.capabilities);
  const preparationStarted = performance.now();
  const preparedRemoteRequest = await cancellation.guard(() =>
    protectArtifactUploadWithLeaseBeats(info, settings, requestWithoutAuthFlag, options),
  );
  // An upload has its own preparation deadline outside the RPC envelope (#4441).
  if (remoteSendBudget && preparedRemoteRequest.uploadedArtifactId) {
    const preparationMs = performance.now() - preparationStarted;
    remoteSendBudget = {
      ...remoteSendBudget,
      deadline: remoteSendBudget.deadline + preparationMs,
      sendBy: remoteSendBudget.sendBy + preparationMs,
    };
  }
  writeInstallInProgressNotice(requestWithoutAuthFlag.command, host.env);

  const request = buildTransportRequest(
    requestWithoutAuthFlag,
    preparedRemoteRequest,
    info,
    requestId,
    debug,
    await readLocalProviderCredentialFingerprint(requestWithoutAuthFlag, info, host.env),
    host.env,
  );
  emitDiagnostic({
    level: 'info',
    phase: 'daemon_request_prepare',
    data: {
      requestId,
      command: requestWithoutAuthFlag.command,
      session: requestWithoutAuthFlag.session,
    },
  });
  return await performDaemonRequestWithCleanup(
    requestWithoutAuthFlag,
    daemon,
    settings,
    async () => {
      // Inside the cleanup-managed send, so a one-shot daemon still retires when this refuses.
      if (req.meta?.coordinateUnit === 'dp') assertDpCoordinatesCapability(info.capabilities);
      const response = await withDiagnosticTimer(
        'daemon_request',
        async () => {
          const send = (sent: DaemonRequest) =>
            sendDaemonRequest(
              info,
              sent,
              settings.transportPreference,
              settings.paths,
              requestTimeoutMs,
              {
                host,
                remoteSendBudget,
                onProgress: options.onProgress,
                signal: options.signal,
                timeoutRecovery: resolveTimeoutRecovery(settings),
                ...(options.leaseCheckedByAdmission ? { leaseCheckedByAdmission: true } : {}),
                dispatch: options.dispatch,
                skipRemoteDiagnostics: options.skipRemoteDiagnostics,
              },
            );
          if (!info.baseUrl || !request.meta?.clientArtifactPaths?.savedScript)
            return await send(request);
          return await sendRemoteScriptOpen(info, request, settings.paths.baseDir, send);
        },
        { requestId, command: req.command },
      );
      return attachSessionAddressHints(response, requestWithoutAuthFlag, settings);
    },
  );
}

/**
 * The transport the CLI and MCP use: `sendToDaemon` behind an explicit `ensureDaemon`. The wrapper
 * loads on the first request, so a CLI start that never reaches the daemon does not pay for it.
 * With a `host`, ensuring and every request read it; without one, each reads the process.
 */
export function createEnsuredDaemonTransport(
  options: EnsuringTransportOptions = {},
): typeof sendToDaemon {
  // The load is memoized as a promise, so concurrent first requests share one wrapper and its
  // ensure-once state.
  let ensured: Promise<typeof sendToDaemon> | undefined;
  return async (req, context) => {
    ensured ??= import('./daemon-client-ensuring.ts').then(({ withEnsuredDaemon }) =>
      withEnsuredDaemon(
        async (request, context) =>
          await sendToDaemonOnHost(
            request,
            context ?? {},
            options.host ?? captureHostEnvironment(process),
            true,
          ),
        options,
      ),
    );
    return await (
      await ensured
    )(req, context);
  };
}

function buildTransportRequest(
  request: Omit<DaemonRequest, 'token'>,
  preparedRemoteRequest: Awaited<ReturnType<typeof prepareRemoteRequestArtifacts>>,
  info: DaemonInfo,
  requestId: string,
  debug: boolean,
  providerCredentialFingerprint: string | undefined,
  env: Readonly<EnvMap>,
): DaemonRequest {
  return {
    ...request,
    positionals: preparedRemoteRequest.positionals,
    flags: preparedRemoteRequest.flags,
    token: info.token,
    meta: {
      ...buildTransportRequestMeta(request, preparedRemoteRequest, requestId, debug),
      ...buildLocalHostEnvMeta(info, env),
      providerCredentialFingerprint,
    },
  };
}

// A remote daemon reads provider credentials from its own host, so only a local daemon is asked
// to compare them, and only when a lease is allocated.
async function readLocalProviderCredentialFingerprint(
  request: Omit<DaemonRequest, 'token'>,
  info: DaemonInfo,
  env: Readonly<EnvMap>,
): Promise<string | undefined> {
  if (isRemoteDaemon(info) || request.command !== 'lease_allocate') return undefined;
  const { leaseProvider: provider, leaseBackend } = leaseScopeFromRequest(request);
  if (!provider) return undefined;
  const [{ providerCredentialFingerprint }, { readPluginInventory }] = await Promise.all([
    import('@agent-device/plugins/credential-fingerprint'),
    import('@agent-device/contracts/plugin-inventory'),
  ]);
  return providerCredentialFingerprint(
    provider,
    env,
    leaseBackend,
    readPluginInventory(info.plugins),
  );
}

// A developer dir is a path on the client's host, so only a local daemon can use it. The macOS app
// backend says which backend this shell expects of the daemon on its own host; a remote daemon runs
// its host's. A blank backend is unset: the caller takes the daemon's.
function buildLocalHostEnvMeta(
  info: DaemonInfo,
  env: Readonly<EnvMap>,
): Pick<NonNullable<DaemonRequest['meta']>, 'developerDir' | 'macOsAppBackend'> {
  if (isRemoteDaemon(info)) return { developerDir: undefined, macOsAppBackend: undefined };
  const { DEVELOPER_DIR: developerDir, AGENT_DEVICE_MACOS_APP_BACKEND: macOsAppBackend } = env;
  return {
    ...(developerDir !== undefined ? { developerDir } : {}),
    ...(macOsAppBackend?.trim() ? { macOsAppBackend } : {}),
  };
}

function buildTransportRequestMeta(
  request: Omit<DaemonRequest, 'token'>,
  preparedRemoteRequest: Awaited<ReturnType<typeof prepareRemoteRequestArtifacts>>,
  requestId: string,
  debug: boolean,
): NonNullable<DaemonRequest['meta']> {
  const meta = request.meta ?? {};
  return {
    ...meta,
    requestId,
    debug,
    ...buildRequestScopeMeta(meta, request.flags),
    ...buildRemoteArtifactMeta(preparedRemoteRequest),
  };
}

function buildRequestScopeMeta(
  meta: NonNullable<DaemonRequest['meta']>,
  flags: DaemonRequest['flags'],
): Pick<
  NonNullable<DaemonRequest['meta']>,
  | 'includeCost'
  | 'cwd'
  | 'sessionExplicit'
  | 'tenantId'
  | 'runId'
  | 'leaseId'
  | 'sessionIsolation'
  | 'lockPolicy'
  | 'lockPlatform'
> {
  return {
    includeCost: meta.includeCost,
    cwd: meta.cwd,
    sessionExplicit: meta.sessionExplicit,
    tenantId: meta.tenantId ?? flags?.tenant,
    runId: meta.runId ?? flags?.runId,
    leaseId: meta.leaseId ?? flags?.leaseId,
    sessionIsolation: meta.sessionIsolation ?? flags?.sessionIsolation,
    lockPolicy: meta.lockPolicy,
    lockPlatform: meta.lockPlatform,
  };
}

function buildRemoteArtifactMeta(
  preparedRemoteRequest: Awaited<ReturnType<typeof prepareRemoteRequestArtifacts>>,
): Pick<
  NonNullable<DaemonRequest['meta']>,
  'uploadedArtifactId' | 'clientArtifactPaths' | 'installSource'
> {
  return {
    ...(preparedRemoteRequest.uploadedArtifactId
      ? { uploadedArtifactId: preparedRemoteRequest.uploadedArtifactId }
      : {}),
    ...(preparedRemoteRequest.clientArtifactPaths
      ? { clientArtifactPaths: preparedRemoteRequest.clientArtifactPaths }
      : {}),
    ...(preparedRemoteRequest.installSource
      ? { installSource: preparedRemoteRequest.installSource }
      : {}),
  };
}

/**
 * ADR 0012 decision 6 (BLOCKER 2, third follow-up): runs `send` and ALWAYS
 * runs cleanup afterward, using cleanup's result (not `send`'s raw result) as
 * the response the caller actually receives — cleanup can discover a
 * shutdown-time repair-commit failure the request itself never knew about (a
 * one-shot repair that completed with no divergence returns SUCCESS
 * immediately; the actual commit is deferred to daemon teardown, which
 * `cleanupDaemonAfterRequest` triggers and inspects). A caught-and-rethrown
 * error (rather than a `return` inside `finally`, which oxlint's
 * `no-unsafe-finally` rejects and which would also make a thrown `send`
 * failure silently swallowed by a later `return`) keeps cleanup running
 * unconditionally while a thrown failure still propagates normally afterward.
 */
async function performDaemonRequestWithCleanup(
  req: Omit<DaemonRequest, 'token'>,
  daemon: EnsuredDaemon,
  settings: DaemonClientSettings,
  send: () => Promise<DaemonResponse>,
): Promise<DaemonResponse> {
  let response: DaemonResponse | undefined;
  let requestFailed = false;
  let requestError: unknown;
  try {
    response = await send();
  } catch (error) {
    requestFailed = true;
    requestError = error;
  }
  const { cleanupDaemonAfterRequest } = await import('./daemon-client-lifecycle.ts');
  const finalResponse = await cleanupDaemonAfterRequest(req, daemon, settings, response);
  if (requestFailed) throw requestError;
  if (!finalResponse) {
    // Unreachable in practice: `requestFailed` is false here, so `response`
    // was successfully set above, and `cleanupDaemonAfterRequest` always
    // returns a response (unchanged or overridden) when given one.
    throw new AppError('COMMAND_FAILED', 'Daemon request produced no response after cleanup');
  }
  return finalResponse;
}

function writeInstallInProgressNotice(command: string | undefined, env: Readonly<EnvMap>): void {
  if (!isInstallLikeCommand(command) || process.stderr.isTTY !== true || env.CI) return;
  process.stderr.write(
    command === PUBLIC_COMMANDS.reinstall ? 'Reinstalling...\n' : 'Installing...\n',
  );
}

function isInstallLikeCommand(command: string | undefined): boolean {
  return (
    command === PUBLIC_COMMANDS.install ||
    command === PUBLIC_COMMANDS.reinstall ||
    command === INTERNAL_COMMANDS.installSource
  );
}

/**
 * Uploads a remote request's artifact under a lease beat, so a large artifact cannot outlive the
 * lease paying for the device it is going to (#2946).
 *
 * Only a remote daemon uploads, and a request that names no lease has nothing to renew, so those two
 * guards answer for the overwhelming majority of requests — and they are what let the beat module
 * stay out of `cli.ts`'s eager closure, which every command pays for. Both are cheap and local: the
 * lease scope is read from the request the caller already built.
 */
function localHttpArtifactEndpoint(
  info: DaemonInfo,
  settings: DaemonClientSettings,
  request: Omit<DaemonRequest, 'token'>,
  endpoint: DaemonInfo & { uploadHandoff?: <T>(start: () => Promise<T>) => Promise<T> },
): DaemonInfo & { uploadHandoff?: <T>(start: () => Promise<T>) => Promise<T> } {
  if (
    request.command !== INTERNAL_COMMANDS.debugCrashes ||
    isRemoteDaemon(info) ||
    !info.httpPort
  ) {
    return endpoint;
  }
  const usesHttp =
    settings.transportPreference === 'http' ||
    (settings.transportPreference === 'auto' &&
      (!info.port || (info.transport !== 'socket' && info.transport !== 'dual')));
  return usesHttp ? { ...endpoint, baseUrl: `http://127.0.0.1:${info.httpPort}` } : endpoint;
}

async function protectArtifactUploadWithLeaseBeats(
  info: DaemonInfo,
  settings: DaemonClientSettings,
  request: Omit<DaemonRequest, 'token'>,
  { dispatch, onProgress, signal: callerSignal }: DaemonTransportOptions,
): Promise<PreparedRemoteRequest> {
  const leaseScope = leaseScopeFromRequest(request);
  const baseEndpoint = dispatch
    ? {
        ...info,
        uploadHandoff: async <T>(start: () => Promise<T>) => {
          const { dispatchDaemonRequest } = await import('./daemon-client-request.ts');
          return await dispatchDaemonRequest(dispatch, start);
        },
      }
    : info;
  const endpoint = localHttpArtifactEndpoint(info, settings, request, baseEndpoint);
  // A checked request uploads nothing (`remoteCheckedRpc`), so it has no phase for a beat to cover.
  if (!isRemoteDaemon(info) || !leaseScope.leaseId || settings.remoteCheckedRpc) {
    return await prepareRemoteRequestArtifacts(
      request,
      endpoint,
      callerSignal ?? new AbortController().signal,
      settings.host,
      onProgress,
    );
  }
  const { buildUploadLeaseHeartbeat, runProtectedLeaseWork } =
    await import('./daemon-client-lease-beat.ts');
  return await runProtectedLeaseWork({
    heartbeat: buildUploadLeaseHeartbeat(info, settings, request, dispatch),
    // The upload stops for either owner of its signal: the lease beat finding the lease gone, or
    // the caller aborting this one call.
    task: (leaseSignal) =>
      prepareRemoteRequestArtifacts(
        request,
        endpoint,
        callerSignal ? AbortSignal.any([leaseSignal, callerSignal]) : leaseSignal,
        settings.host,
        onProgress,
      ),
    callerSignal,
  });
}

/** Guards a client call against cancellation before dispatch and during connection-free phases. */
export { createRequestGuard };

/**
 * One owner's answer to "which reader do my local identity reads use": a lazy resolver caches the
 * resolved observer for the owner, and the resolution happens at the first read that needs it.
 */
export type IdentityReaderResolver = Readonly<{
  resolve(): Promise<DarwinIdentityObserver | undefined>;
}>;

// One import promise for every resolver: the module loads at the first resolution, never at
// import time.
let identityPluginSync: Promise<typeof import('@agent-device/plugins/plugin-sync')> | undefined;

function loadIdentityPluginSync(): Promise<typeof import('@agent-device/plugins/plugin-sync')> {
  identityPluginSync ??= import('@agent-device/plugins/plugin-sync');
  return identityPluginSync;
}

export function createIdentityReaderResolver(
  host: Pick<HostEnvironment, 'env'>,
): IdentityReaderResolver {
  let resolving: Promise<DarwinIdentityObserver | undefined> | undefined;
  return {
    resolve: () => {
      if (resolving !== undefined) return resolving;
      // The in-flight attempt is cached so concurrent resolvers share one read. A resolved
      // observer stays cached; a missing or rejected answer clears the cache, so the next resolve
      // retries and picks up an explicit selection made after a miss.
      const attempt = (async () => {
        const { resolveDarwinIdentityReader } = await loadIdentityPluginSync();
        return await resolveDarwinIdentityReader(host.env);
      })();
      resolving = attempt.then(
        (observer) => {
          if (observer === undefined) resolving = undefined;
          return observer;
        },
        (error: unknown) => {
          resolving = undefined;
          throw error;
        },
      );
      return resolving;
    },
  };
}

/**
 * Runs `task` inside an identity scope bound to the resolver's cached observer; an empty observer
 * binds too, so the scope shadows any process-wide binding. The resolution and the reader module
 * load are pre-dispatch waits: a cancellation releases them at once, and nothing dispatches after
 * one.
 */
export async function withScopedIdentityReader<T>(
  resolver: IdentityReaderResolver,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const wait = createStartupWaitGuard({ signal });
  const observer = await wait.guard(() => resolver.resolve());
  const hostKit = await wait.guard(() => import('@agent-device/host-kit/process'));
  return await hostKit.runWithDarwinIdentityScope(async () => {
    await hostKit.bindDarwinIdentityObserver(observer);
    // No await stands between this check and the dispatch.
    wait.refuseIfAborted();
    return await task();
  });
}

/**
 * The one transport primitive every request goes through: it sends a request to the daemon `info`
 * names, with the caller's cancellation, timeout budget and recovery policy. `sendToDaemon` resolves
 * a daemon first; a caller that already holds the registration of a daemon it must not start,
 * replace or retire (tooling that drives a daemon another build started) sends through it directly,
 * with `timeoutRecovery: 'none'`.
 */
export { sendDaemonRequest };

/**
 * Starts the local daemon on a state directory if none is usable. Loaded on first call: a client
 * that only attaches never pays for the startup and replacement machinery.
 */
export async function ensureDaemon(options: EnsureDaemonOptions = {}): Promise<DaemonConnection> {
  const host = lifecycleHostOf(options.host);
  // A requestless ensure prepares plugins before it may start a daemon; the CLI and MCP transport
  // decide per request instead.
  await (await import('@agent-device/plugins/plugin-sync')).prepareInstalledPlugins(host);
  // The installed reader answers the launch's identity reads — the birth probe included — so a
  // plugin-selected host proves its daemon from the plugin rather than the process table. The
  // requestless ensure carries no signal, so the scope binds without a cancellation guard.
  return await withScopedIdentityReader(createIdentityReaderResolver(host), async () => {
    const { ensureDaemon: ensure } = await import('./daemon-client-ensure.ts');
    return await ensure(options, host);
  });
}

/**
 * The host an SDK lifecycle call runs on: the caller's, or this process's when it names none, as
 * `ensureDaemon` resolves it.
 */
export function lifecycleHostOf(host: HostEnvironment | undefined): HostEnvironment {
  return host ?? captureHostEnvironment(process);
}

/** Stops the daemon a record names, loaded on first call like the rest of the lifecycle. */
export async function stopRecordedDaemon(
  record: DaemonStopIdentity,
  target: { paths: DaemonPaths; host: HostEnvironment },
  options?: RecordedDaemonStopOptions,
): Promise<DaemonStopResult> {
  const { stopRecordedDaemon: stop } = await import('./daemon-client-stop.ts');
  return await stop(record, target, options);
}

/**
 * What this tree would launch a daemon from. The package entry loads the transport closure;
 * this helper loads the launch identity implementation on first call.
 */
export async function resolveLocalDaemonCodeIdentity(): Promise<DaemonCodeIdentity> {
  const { resolveLocalDaemonCodeIdentity: resolve } = await import('./daemon-launch-spec.ts');
  return await resolve();
}

/**
 * Refuses `daemonRpc: checked` unless the remote endpoint advertises the `checked-rpc` capability in
 * `/health`, and, when it is a proxy, so does the daemon behind it. The probe goes through the same
 * base URL and trust validation as every remote request. It resolves to the fingerprint of the exact
 * target a checked call will reach, which is all `connect` records. No error it raises names the
 * endpoint.
 */
export async function assertRemoteServesCheckedRpc(
  flags: Pick<DaemonRequest['flags'] & object, 'daemonBaseUrl'> & { daemonAuthToken?: string },
  host: HostEnvironment,
): Promise<string> {
  const [lifecycle, checked] = await Promise.all([
    import('./daemon-client-lifecycle.ts'),
    import('./daemon-client-checked-rpc.ts'),
  ]);
  try {
    const settings = lifecycle.resolveClientSettings(
      {
        session: 'default',
        command: 'connect',
        positionals: [],
        flags: { daemonBaseUrl: flags.daemonBaseUrl },
      },
      flags.daemonAuthToken,
      host,
    );
    if (!settings.remoteBaseUrl) throw checked.checkedRpcWithoutEndpointError();
    const info: DaemonInfo = {
      token: settings.remoteAuthToken ?? '',
      pid: 0,
      baseUrl: settings.remoteBaseUrl,
    };
    checked.assertHealthServesCheckedRpc(await readRemoteDaemonHealth(info));
    return lifecycle.checkedRpcTargetFingerprint(settings.remoteBaseUrl);
  } catch (error) {
    throw checked.withoutEndpoint(error);
  }
}

/** The local HTTP daemon `agent-device proxy` forwards to, started if none is usable. */
export async function ensureProxyUpstreamDaemon(
  options: ProxyUpstreamDaemonOptions,
): Promise<ProxyUpstreamDaemon> {
  const { ensureProxyUpstreamDaemon: ensure } = await import('./daemon-client-proxy-upstream.ts');
  return await ensure(options);
}
