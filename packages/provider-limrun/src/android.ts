import type { LimrunSyncCache } from './sync-cache.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createInstanceClient as createAndroidInstanceClient,
  type InstanceClient as LimrunAndroidClient,
} from '@limrun/api/instance-client';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import type {
  DeviceLease,
  ProviderDeviceInstallOptions,
  ProviderDeviceInstallResult,
  ProviderPortReverseOptions,
} from '@agent-device/contracts/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type {
  LimrunAdbCommandOptions,
  LimrunAdbCommandResult,
  LimrunAdbExecutor,
  LimrunAdbProvider,
  LimrunPortReverseEndpoint,
  LimrunRuntimeDependencies,
} from './runtime-dependencies.ts';
import type { AndroidAdbInvocation } from '@agent-device/platform-android/mechanics';
import type { LimrunInstanceOwnership } from './instance-access.ts';
import { normalizeOptionalString } from './strings.ts';
import {
  awaitLimrunDeploymentOperation,
  type LimrunRequestOperationDrain,
} from './request-cancellation.ts';

/** Why a Limrun Android operation refused. */
const LIMRUN_ANDROID_REASONS = {
  // The ADB tunnel of this lease was already cleaned up, so nothing can be typed over it.
  adbTunnelCleanedUp: { reason: 'limrun_adb_tunnel_cleaned_up' },
} as const satisfies ReasonTable<'limrun provider'>;

type LimrunAdbTunnel = import('./host-adb-tunnel.ts').LimrunHostAdbTunnel;

type LimrunAndroidAdbSession = {
  platform: 'android';
  lease: DeviceLease;
  instanceId: string;
  readonly ownership: LimrunInstanceOwnership;
  device: DeviceInfo;
  syncCache?: LimrunSyncCache;
  client: LimrunAndroidClient;
  /** Instance bearer token; the recording download the SDK would run inline is done by the host instead. */
  readonly token: string;
  readonly apiUrl: string;
  readonly adbUrl: string;
  adbTunnel?: LimrunAdbTunnel;
  /** Ends the host exclusion of this session's tunnel serial; set from before the connect until after the disconnect. */
  releaseHostSerial?: () => void;
  adbSerial?: string;
  adbTunnelPromise?: Promise<string>;
  /**
   * Set once teardown has begun for this session, before it yields. The host ADB endpoint is
   * process-wide, so neither a caller that kept an interactor from this session nor a tunnel this session had
   * already started may leave one no owner can tear down any more.
   */
  adbTunnelRetired?: boolean;
  /**
   * Where teardown points this session's ADB route while it ends an endpoint: at that endpoint, whatever the
   * session's own public route says about it. Only this session's cleanup sets it, and only for as long as it
   * is dispatching, so no caller that kept an interactor can reach a serial that is on its way out.
   */
  adbReverseExecutor?: LimrunAdbExecutor;
  readonly dependencies: Pick<LimrunRuntimeDependencies, 'android' | 'host'>;
};

export type LimrunAndroidSession = LimrunAndroidAdbSession & {
  adbProvider: LimrunAdbProvider;
};

export async function createLimrunAndroidSession(
  options: {
    lease: DeviceLease;
    instanceId: string;
    ownership: LimrunInstanceOwnership;
    device: DeviceInfo;
    apiUrl: string;
    adbUrl: string;
    token: string;
  },
  dependencies: Pick<LimrunRuntimeDependencies, 'android' | 'host'>,
): Promise<LimrunAndroidSession> {
  // The wrapper is loaded here, not imported: the runtime façade keeps its merge-base eager closure
  // (ADR-0027), and this is one of the two routes that builds an instance client.
  const { connectLimrunInstanceClient } = await import('./instance-error-scrubbing.ts');
  const { awaitLimrunAttach } = await import('./attach-instance.ts');
  const connecting = connectLimrunInstanceClient(createAndroidInstanceClient, {
    apiUrl: options.apiUrl,
    adbUrl: options.adbUrl,
    token: options.token,
  });
  const client = await (options.ownership === 'attached'
    ? awaitLimrunAttach(connecting)
    : connecting);
  const session: LimrunAndroidAdbSession = {
    platform: 'android',
    lease: options.lease,
    instanceId: options.instanceId,
    ownership: options.ownership,
    device: options.device,
    client,
    apiUrl: options.apiUrl,
    adbUrl: options.adbUrl,
    token: options.token,
    dependencies,
  };
  const adbProvider: LimrunAdbProvider = {
    exec: async (args, execOptions) => await runLimrunAndroidAdb(session, args, execOptions),
    route: dependencies.android.createAdbRoute(),
    text: async (request) => {
      // Loaded on the text-entry path to keep this provider's declared import-time closure budget.
      const { createLimrunAndroidTextInjector } = await import('./android-text-entry.ts');
      await createLimrunAndroidTextInjector(client)(request);
    },
  };
  // The reverse manager has to outlive this session's own ADB route: its cleanup clears reverse mappings off a
  // device the session is disconnecting, after retirement has closed that route to every caller. So it dispatches
  // through a route of its own, which is the session's route until cleanup takes it over.
  adbProvider.reverse = await dependencies.android.createPortReverse(
    async (args, options) => await runLimrunAndroidReverseAdb(session, args, options),
    { noRebind: options.ownership === 'attached' },
  );
  return Object.assign(session, { adbProvider });
}

export function createLimrunAndroidInteractor(session: LimrunAndroidSession): Interactor {
  return session.dependencies.android.createInteractor(session.device, session.adbProvider);
}

export async function installLimrunAndroidApp(
  session: LimrunAndroidSession,
  installablePath: string,
  options?: ProviderDeviceInstallOptions,
  signal?: AbortSignal,
  operationDrain?: LimrunRequestOperationDrain,
): Promise<ProviderDeviceInstallResult> {
  signal?.throwIfAborted();
  const { LimrunSyncCache } = await import('./sync-cache.ts');
  const syncCache = (session.syncCache ??= new LimrunSyncCache());
  // The shared deployment owner must retain the artifact until sync finishes reading it.
  const result = await awaitLimrunDeploymentOperation(
    operationDrain,
    syncCache.run(
      installablePath,
      'android',
      (basisCacheDir) =>
        session.client.syncApp(installablePath, {
          basisCacheDir,
          install: true,
          watch: false,
          launchMode: options?.relaunch ? 'RelaunchIfRunning' : 'None',
        }),
      signal,
    ),
  );
  signal?.throwIfAborted();
  const packageName =
    normalizeOptionalString(result.installedBundleId) ??
    normalizeOptionalString(options?.packageNameHint);
  const appName = packageName
    ? await session.dependencies.android.inferAppName(packageName)
    : undefined;
  return {
    ...(packageName ? { packageName, launchTarget: packageName } : {}),
    ...(appName ? { appName } : {}),
  };
}

export async function configureLimrunAndroidPortReverse(
  session: LimrunAndroidSession,
  options: ProviderPortReverseOptions,
): Promise<void> {
  await session.adbProvider.reverse?.ensure({
    local: tcpEndpoint(options.devicePort),
    remote: tcpEndpoint(options.hostPort),
    ownerId: options.name,
  });
}

export async function cleanupLimrunAndroidAdbTunnel(session: LimrunAndroidSession): Promise<void> {
  // Retire first, before yielding: the host ADB endpoint is process-wide, so from this step on no retained
  // interactor can raise a tunnel, and a tunnel already in flight ends where it lands.
  session.adbTunnelRetired = true;
  // The helper state this session's route holds is closed first; its later commands keep none.
  await session.dependencies.android.closeAdbRoute(session.adbProvider.route).catch(() => {});
  // Cleanup keeps the serial it finds, or the one the in-flight start publishes while this step waits on it:
  // a start answering into a retired session records its endpoint here first, because this cleanup is the only
  // route left that can reach it.
  const started = await session.adbTunnelPromise?.catch(() => undefined);
  session.adbTunnelPromise = undefined;
  const serial = session.adbSerial ?? started;
  try {
    if (serial) {
      // Clearing this session's reverse mappings means reaching the device this cleanup is about to disconnect,
      // and this session's public ADB route is closed from the step above. So its reverse manager is pointed at
      // an executor of this cleanup's own, addressed at the serial being ended — a serial no retained caller can
      // ask for.
      session.adbReverseExecutor = async (args, options) =>
        await runLimrunAndroidAdbAtSerial(session, serial, args, options);
      // The teardown's marker covers this route and every dispatch this cleanup starts from it, including a
      // reverse manager that answers a later request of its own inside the same await chain. A caller command
      // that reaches this route through any other path carries no marker.
      await limrunAdbTeardownScope.run(true, async () => {
        await cleanupAndroidPortReverse(session);
      });
      await session.dependencies.host
        .runAdb(session.dependencies.android.hostAdbInvocation(['disconnect', serial]), {
          allowFailure: true,
          timeoutMs: 10_000,
        })
        .catch(() => {});
    }
  } finally {
    session.adbReverseExecutor = undefined;
    closeLimrunAndroidAdbTunnel(session);
  }
}

/**
 * Ends the tunnel this session holds, once. A tunnel that answered only after its session was retired
 * lands here, because retirement alone cannot reach it; nothing else is left to end it.
 */
function closeLimrunAndroidAdbTunnel(session: LimrunAndroidAdbSession): void {
  const tunnel = session.adbTunnel;
  const releaseHostSerial = session.releaseHostSerial;
  session.adbTunnel = undefined;
  session.adbSerial = undefined;
  session.releaseHostSerial = undefined;
  try {
    tunnel?.close();
  } finally {
    releaseHostSerial?.();
  }
}

async function cleanupAndroidPortReverse(session: LimrunAndroidSession): Promise<void> {
  const reverse = session.adbProvider.reverse;
  if (!reverse?.list) return;
  const mappings = await reverse.list().catch(() => []);
  const owners = new Set<string>();
  for (const mapping of mappings) {
    if (mapping.ownerId) owners.add(mapping.ownerId);
  }
  await Promise.allSettled(
    [...owners].map(async (ownerId) => await reverse.removeAllOwned(ownerId)),
  );
}

async function runLimrunAndroidAdb(
  session: LimrunAndroidAdbSession,
  args: readonly string[],
  options?: LimrunAdbCommandOptions,
): Promise<LimrunAdbCommandResult> {
  const serial = await ensurePersistentAndroidAdbSerial(session);
  return await runLimrunAndroidAdbAtSerial(session, serial, args, options);
}

/**
 * Whether one dispatch belongs to a session's teardown: true only for the dispatches that teardown itself
 * started. A provider that hands a caller command to the reverse route — a reverse command queued inside an
 * operation of its own — carries no marker, so the manager cannot have a caller's mapping bound at a serial
 * that is on its way out. A marker set by one session never authorises another session's route.
 *
 * Requirement this rests on: the reverse manager must dispatch its caller's commands within the caller's
 * async context. A manager that answered from work it scheduled outside this call (an internal queue drained
 * by a timer, or a driver loop made at construction) would run the teardown's removals without this marker,
 * and the mappings would survive the session they were made for.
 */
const limrunAdbTeardownScope = new AsyncLocalStorage<boolean>();

/**
 * The reverse manager's own route to the device. It is the session's route while the session is live, and
 * cleanup's route of its own once the session is retired: clearing reverse mappings means reaching the device
 * that is about to be disconnected, and that has to stay possible after every caller of this session was
 * refused. Only a dispatch that carries its session's teardown scope may use the teardown's executor, so no
 * caller command is ever dispatched at the serial the teardown is ending.
 */
async function runLimrunAndroidReverseAdb(
  session: LimrunAndroidAdbSession,
  args: readonly string[],
  options?: LimrunAdbCommandOptions,
): Promise<LimrunAdbCommandResult> {
  const atSerial = limrunAdbTeardownScope.getStore() ? session.adbReverseExecutor : undefined;
  if (atSerial !== undefined) return await atSerial(args, options);
  return await runLimrunAndroidAdb(session, args, options);
}

/**
 * Dispatches one command at a serial the caller already holds, which is where both of this provider's ADB routes
 * end up. The tunnel serial is this provider's own addressing decision: it goes on the invocation's target, so
 * the command array the Android cluster handed over reaches the host unchanged.
 */
async function runLimrunAndroidAdbAtSerial(
  session: LimrunAndroidAdbSession,
  serial: string,
  args: readonly string[],
  options?: LimrunAdbCommandOptions,
): Promise<LimrunAdbCommandResult> {
  const invocation = session.dependencies.android.deviceAdbInvocation(serial, args);
  const result = await runLimrunAndroidAdbCommand(session.dependencies, session.token, invocation, {
    ...options,
    timeoutMs: options?.timeoutMs ?? 30_000,
  });
  return await requireSuccessfulLimrunAndroidAdb(
    invocation,
    result,
    options?.allowFailure,
    session.dependencies,
  );
}

export async function runLimrunAndroidAdbCommand(
  dependencies: Pick<LimrunRuntimeDependencies, 'android' | 'host'>,
  token: string,
  invocation: AndroidAdbInvocation,
  options?: LimrunAdbCommandOptions,
): Promise<LimrunAdbCommandResult> {
  let result: LimrunAdbCommandResult;
  try {
    result = await dependencies.host.runAdb(invocation, options);
  } catch (error) {
    const { scrubInstanceCommandFailure } = await import('./instance-error-scrubbing.ts');
    throw scrubInstanceCommandFailure(error, [token]);
  }
  if (result.exitCode === 0) return result;
  const { safeInstanceErrorText } = await import('./error-text.ts');
  const failure =
    result.failure === undefined
      ? (dependencies.android.classifyAdbFailure(result.stderr, result.stdout) ?? null)
      : result.failure;
  return {
    ...result,
    failure,
    stdout: safeInstanceErrorText(result.stdout, [token]),
    stderr: safeInstanceErrorText(result.stderr, [token]),
  };
}

export async function readLimrunAndroidLogs(
  dependencies: Pick<LimrunRuntimeDependencies, 'android'>,
  token: string,
  adb: LimrunAdbExecutor,
  lineLimit: number,
): Promise<string> {
  const { safeInstanceErrorText } = await import('./error-text.ts');
  return safeInstanceErrorText(await dependencies.android.readLogs(adb, lineLimit), [token]);
}

/** Publishes a tunnel serial on the host adb server: a server-level `adb connect`. */
export async function connectLimrunHostAdbSerial(
  dependencies: Pick<LimrunRuntimeDependencies, 'android' | 'host'>,
  token: string,
  serial: string,
): Promise<void> {
  const connect = dependencies.android.hostAdbInvocation(['connect', serial]);
  const result = await runLimrunAndroidAdbCommand(dependencies, token, connect, {
    timeoutMs: 30_000,
  });
  await requireSuccessfulLimrunAndroidAdb(connect, result, false, dependencies);
}

async function requireSuccessfulLimrunAndroidAdb(
  invocation: AndroidAdbInvocation,
  result: LimrunAdbCommandResult,
  allowFailure: boolean | undefined,
  dependencies: Pick<LimrunRuntimeDependencies, 'android'>,
): Promise<LimrunAdbCommandResult> {
  if (result.exitCode !== 0 && allowFailure !== true) {
    throw await dependencies.android.adbError(
      'Limrun Android ADB command failed',
      result,
      invocation,
    );
  }
  return result;
}

async function ensurePersistentAndroidAdbSerial(session: LimrunAndroidAdbSession): Promise<string> {
  // Retirement is checked before any serial is read, including one this session cached: a caller that kept an
  // interactor from a session whose cleanup answered is refused the same as one that arrives first. The serial
  // of a session being torn down is that teardown's alone, and its reverse manager reaches it through the
  // executor it was handed, not through this route.
  if (session.adbTunnelRetired) throw alreadyCleanedUp(session);
  if (session.adbSerial) return session.adbSerial;
  const pending = session.adbTunnelPromise ?? startAndroidAdbTunnel(session);
  session.adbTunnelPromise = pending;
  try {
    return await pending;
  } catch (error) {
    if (session.adbTunnelPromise === pending) session.adbTunnelPromise = undefined;
    throw error;
  }
}

async function startAndroidAdbTunnel(session: LimrunAndroidAdbSession): Promise<string> {
  const { publishLimrunHostAdbTunnel } = await import('./host-adb-tunnel.ts');
  const published = await publishLimrunHostAdbTunnel({
    adbUrl: session.adbUrl,
    token: session.token,
    dependencies: session.dependencies,
    connect: async (serial) =>
      await connectLimrunHostAdbSerial(session.dependencies, session.token, serial),
    retired: () => session.adbTunnelRetired === true,
  });
  // Nothing between this call's start and the publication below lets a second tunnel be raised, so a session
  // retired while this tunnel was being raised records it all the same: its cleanup is the one route that can
  // still reach it, and it is awaiting this promise. Refusal alone would leave the endpoint on the host with
  // nobody left to disconnect it.
  session.adbTunnel = published.tunnel;
  session.adbSerial = published.serial;
  session.releaseHostSerial = published.releaseHostSerial;
  if (session.adbTunnelRetired) throw alreadyCleanedUp(session);
  return published.serial;
}

function alreadyCleanedUp(session: LimrunAndroidAdbSession): AppError {
  return new AppError(
    'SESSION_NOT_FOUND',
    `Limrun ADB tunnel for instance '${session.instanceId}' was already cleaned up`,
    {
      reason: LIMRUN_ANDROID_REASONS.adbTunnelCleanedUp.reason,
      // The tunnel is gone whether the instance's delete confirmed or is still held for retry, so the hint
      // sends the caller to a new lease, and to Limrun only for the state where a release would refuse again.
      hint: `This interactor's ADB tunnel is closed for lease '${session.lease.leaseId}'. Open a new lease. If this lease's release was refused as an unconfirmed delete, ask Limrun to delete the instance first.`,
    },
  );
}

function tcpEndpoint(port: number): LimrunPortReverseEndpoint {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new AppError('INVALID_ARGS', `Invalid Android tcp reverse port: ${port}`);
  }
  return `tcp:${port}`;
}
