import { randomUUID } from 'node:crypto';
import type { ProviderPluginHost } from 'agent-device/plugins';
import type {
  DeviceInventoryProvider,
  DeviceLease,
  LeaseLifecycleContext,
  LeaseLifecycleProvider,
  ProviderDeviceRuntime,
  ProviderExpiredLeaseRecovery,
} from '@agent-device/contracts/device';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOwner,
  PlatformRuntimeProviderModule,
} from '@agent-device/contracts/platform-runtime-operations';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { matchesPlatformSelector } from '@agent-device/kernel/device';
import { AppError, errorMessage, type ReasonTable } from '@agent-device/kernel/errors';
import {
  parseRevylDeviceId,
  platformForRevylLeaseBackend,
  REVYL_PROVIDER,
  revylSessionIdForLease,
  type RevylPlatform,
} from './device.ts';
import {
  createRevylActionClient,
  createRevylClient,
  isRevylSessionGone,
  type RevylActionClient,
  type RevylClient,
} from './revyl-client.ts';
import type {
  CloudArtifactProvider,
  CloudArtifactsQuery,
  CloudArtifactsResult,
} from '@agent-device/contracts/observability';
import {
  revylRouteIdentity,
  revylSessionViewerUrl,
  type RevylAttachedRoute,
} from './credentials.ts';
import {
  attachRevylSession,
  keepRevylSessionAlive,
  REVYL_ALLOCATION_TIMEOUT_MS,
  revylCallerGaveUp,
  revylCleanupPending,
  startRevylSession,
  stopRevylSession,
  type RevylCallerBudget,
  type RevylRentedSession,
  type RevylSession,
} from './revyl-session.ts';
import {
  createProviderLeaseTable,
  type ProviderLeaseCleanupScope,
  type ProviderLeaseDriver,
  type ProviderLeaseTable,
} from '@agent-device/provision-kit/provider-lease-table';
import { createRevylInteractor } from './interactor.ts';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { resolveRevylRuntimeInstance } from './runtime-instance.ts';
import type { RevylStartRequest } from './session-allocation.ts';
import type { RevylDeploymentSession } from './deployment.ts';

/** Why the Revyl runtime refuses a lease request. */
const REVYL_RUNTIME_REASONS = {
  // The lease is being released, so it cannot serve another allocation.
  leaseReleasing: { reason: 'provider-lease-releasing' },
  // The provider runtime is ending the sessions it holds, so it takes no new work.
  runtimeShuttingDown: { reason: 'runtime-shutting-down' },
} as const satisfies ReasonTable<'revyl provider'>;

/** What one lease's start asks Revyl for, with the platform the lease was admitted for. */
type RevylLeaseRequest = Readonly<{
  selection: RevylStartRequest & { platform: RevylPlatform };
  rental?: LeaseLifecycleContext['rental'];
}>;

export type RevylRuntimeOptions = Readonly<
  {
    /** Sent in `User-Agent` so Revyl can attribute a session to the CLI that started it. */
    clientVersion: string;
    diagnostics?: ProviderPluginHost['diagnostics'];
    /**
     * The device model and OS version to request, from the connect profile. Revyl picks a device from
     * them when they are set and from its own default pool when they are not.
     */
    deviceModel?: string;
    osVersion?: string;
  } & (
    | {
        apiKey: string;
        /** Overrides the Revyl backend origin; unset uses the public backend. */
        backendUrl?: string;
        attached?: undefined;
      }
    | {
        /**
         * Attached mode: a session that another owner started and ends. The runtime binds the lease
         * to it and sends only device actions, straight to Revyl.
         */
        attached: RevylAttachedSession;
      }
  )
>;

/** A session another owner started: its id, where its calls go with which token, and when the token ends. */
export type RevylAttachedSession = Readonly<{
  sessionId: string;
  route: RevylAttachedRoute;
  /** Epoch ms; the idle-clock refresh runs until then. */
  endsAt: number;
}>;

export type RevylRuntimeRegistration = Readonly<{
  runtime: RevylRuntime;
  platformModule: PlatformRuntimeProviderModule;
}>;

export type RevylRuntime = ProviderDeviceRuntime & {
  recoverExpiredLease: ProviderExpiredLeaseRecovery;
  hasLiveSession(device: DeviceInfo): boolean;
  getDeploymentSession(device: DeviceInfo): RevylDeploymentSession | undefined;
};

/**
 * Builds the Revyl runtime and the owner the host loads its bindings through. The owner's module is
 * loaded on first bind, so a session that only rents a device never evaluates the platform-runtime
 * graph.
 */
export function createRevylRuntime(options: RevylRuntimeOptions): RevylRuntimeRegistration {
  const runtime = new RevylRuntimeImplementation(options);
  const owner = providerRuntimeOwner(REVYL_PROVIDER, runtime.rentalRecoveryPrincipal);
  if (owner.kind !== 'provider-runtime') throw new TypeError('Invalid Revyl runtime owner');
  return Object.freeze({
    runtime,
    platformModule: Object.freeze({
      owner,
      loadRuntime: async (host: PlatformRuntimeHost) =>
        await loadRevylPlatformRuntime(runtime, owner.instance, host),
    }),
  });
}

class RevylRuntimeImplementation implements ProviderDeviceRuntime {
  private readonly options: RevylRuntimeOptions;
  /** The renting client; an attached runtime has none, so it can never start or stop a session. */
  private readonly client: RevylClient | undefined;
  /** Every lease this runtime rents a device for, until Revyl confirms that device's `/stop`. */
  private readonly leases: ProviderLeaseTable<RevylSession, RevylRentedSession, RevylLeaseRequest>;
  /** Ends an attached session's idle-clock refresh; a no-op for a runtime that rents. */
  private readonly endAttachment: () => void = () => {};
  /**
   * The Revyl page of a session this runtime rented, by session id. An attached runtime has none: the
   * session belongs to the cloud service's organization, whose pages its user cannot open.
   */
  private readonly viewerUrl: (sessionId: string) => string | undefined = () => undefined;
  /**
   * The session of each lease this runtime released, so `artifacts` can still name its page after
   * close. A running lease is read from the lease table instead.
   */
  private readonly sessionByLease = new Map<string, string>();
  readonly provider = REVYL_PROVIDER;
  readonly rentalRecoveryPrincipal: string;

  readonly leaseLifecycle: LeaseLifecycleProvider = {
    allocate: (lease, context) => this.allocate(lease, context),
    recoverRental: async (lease, { reconciliationKey, instanceId }) => {
      requireRevylLease(lease, 'recover');
      // An attached runtime rents nothing: the session's own owner ends it.
      if (this.client === undefined) return true;
      const sessionId = instanceId ?? reconciliationKey;
      if (!sessionId) return false;
      try {
        await stopRevylSession(this.client, sessionId);
        return true;
      } catch (error) {
        if (!isRevylSessionGone(error)) throw error;
        // A missing preassigned session may still be starting.
        return instanceId !== undefined;
      }
    },
    release: async (lease) => {
      if (lease.leaseProvider !== this.provider) return undefined;
      try {
        return { release: 'confirmed', provider: await this.release(lease) };
      } catch (error) {
        return { release: 'unknown', error };
      }
    },
  };

  /**
   * The session's Revyl page as a provider-session artifact. It shows the device live while the
   * session runs and its recording once it ends, so `artifacts` answers the same link before and
   * after `close`.
   */
  readonly cloudArtifacts: CloudArtifactProvider = {
    listCloudArtifacts: async (query) => this.listCloudArtifacts(query),
  };

  readonly recoverExpiredLease: ProviderExpiredLeaseRecovery = async (lease) => {
    requireRevylLease(lease, 'recover');
    await this.leases.recover(lease);
  };

  readonly deviceInventoryProvider: DeviceInventoryProvider = async (request) => {
    if (request.leaseProvider !== this.provider || !request.leaseId) return null;
    const session = this.leases.live(request.leaseId);
    if (!session) return null;
    // `--platform ios` names the same device as `--platform apple`, so the request is answered with
    // the platform selector's own rule rather than a field compare that would drop it.
    return matchesPlatformSelector(session.device, request.platform) ? [session.device] : [];
  };

  constructor(options: RevylRuntimeOptions) {
    this.options = options;
    if (options.attached !== undefined) {
      const { route, sessionId, endsAt } = options.attached;
      this.client = undefined;
      this.rentalRecoveryPrincipal = resolveRevylRuntimeInstance({
        attachedRoute: revylRouteIdentity(route),
      });
      const attached = createAttachedRevylLeaseDriver(
        createRevylActionClient(route, options.clientVersion),
        sessionId,
        endsAt,
        options.diagnostics,
      );
      this.leases = createProviderLeaseTable(attached.driver);
      this.endAttachment = attached.end;
      return;
    }
    if (!options.apiKey.trim()) {
      throw new TypeError('Revyl runtime requires an apiKey');
    }
    const client = createRevylClient({
      apiKey: options.apiKey,
      ...(options.backendUrl === undefined ? {} : { backendUrl: options.backendUrl }),
      clientVersion: options.clientVersion,
    });
    this.client = client;
    this.viewerUrl = (sessionId) => revylSessionViewerUrl(client.backendUrl, sessionId);
    this.rentalRecoveryPrincipal = resolveRevylRuntimeInstance(options);
    this.leases = createProviderLeaseTable(createRevylLeaseDriver(client, options.diagnostics));
  }

  ownsDevice(device: DeviceInfo): boolean {
    return parseRevylDeviceId(device.id) !== undefined;
  }

  hasLiveSession(device: DeviceInfo): boolean {
    return this.sessionForDevice(device) !== undefined;
  }

  getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined {
    const session = this.sessionForDevice(device);
    // The runner carries the command's signal, so paced work (a delayed fill) stops when the caller
    // hangs up.
    return session ? createRevylInteractor(session, runner?.signal) : undefined;
  }

  getDeploymentSession(device: DeviceInfo): RevylDeploymentSession | undefined {
    const session = this.sessionForDevice(device);
    return session
      ? {
          runId: session.runId,
          sessionId: session.sessionId,
          platform: session.platform,
          client: session.client,
        }
      : undefined;
  }

  async shutdown(): Promise<void> {
    await this.leases.shutdown();
    this.endAttachment();
  }

  private async allocate(
    lease: DeviceLease,
    context?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown> | undefined> {
    const platform =
      lease.leaseProvider === this.provider
        ? platformForRevylLeaseBackend(lease.backend)
        : undefined;
    if (platform === undefined) return undefined;
    const {
      rejectRefusedRevylProfileFields,
      requireSameRevylStartRequest,
      resolveRevylStartRequest,
    } = await import('./session-allocation.ts');
    // Before the join below: an allocation that reuses a live lease still carries flags of its own,
    // and Revyl reads none of them — whether it starts a device or joins one that is starting.
    rejectRefusedRevylProfileFields(context);
    const selection = {
      ...resolveRevylStartRequest(context, {
        ...(this.options.deviceModel === undefined
          ? {}
          : { deviceModel: this.options.deviceModel }),
        ...(this.options.osVersion === undefined ? {} : { osVersion: this.options.osVersion }),
      }),
      platform,
    };
    const session = await this.leases.allocate(
      lease,
      { selection, rental: context?.rental },
      {
        ...revylCallerBudget(context),
        requireJoinable: (started) =>
          requireSameRevylStartRequest(lease.leaseId, started.selection, selection),
      },
    );
    return this.allocationResult(session);
  }

  private rememberSession(leaseId: string, sessionId: string): void {
    this.sessionByLease.delete(leaseId);
    this.sessionByLease.set(leaseId, sessionId);
    if (this.sessionByLease.size > REMEMBERED_SESSIONS) {
      const oldest = this.sessionByLease.keys().next().value;
      if (oldest !== undefined) this.sessionByLease.delete(oldest);
    }
  }

  private listCloudArtifacts(query: CloudArtifactsQuery): CloudArtifactsResult | undefined {
    if (this.client === undefined) return undefined;
    if (query.provider !== undefined && query.provider !== this.provider) return undefined;
    const sessionId =
      query.providerSessionId ??
      (query.leaseId === undefined
        ? undefined
        : (this.leases.live(query.leaseId)?.sessionId ?? this.sessionByLease.get(query.leaseId)));
    if (sessionId === undefined) return undefined;
    const url = this.viewerUrl(sessionId);
    if (url === undefined) {
      return {
        provider: REVYL_PROVIDER,
        status: 'unavailable',
        cloudArtifacts: [],
        providerSessionId: sessionId,
        message: 'Revyl links sessions only on its public backend, https://backend.revyl.ai.',
      };
    }
    return {
      provider: REVYL_PROVIDER,
      status: 'ready',
      providerSessionId: sessionId,
      cloudArtifacts: [
        {
          provider: REVYL_PROVIDER,
          kind: 'provider-session',
          name: 'Revyl session',
          url,
          providerSessionId: sessionId,
          availability: 'ready',
        },
      ],
      message:
        "The Revyl session page shows the device live while the session runs, then its recording. It opens for a signed-in member of the API key's organization.",
    };
  }

  /**
   * What the lease lifecycle reports for one session, at allocation or release. The core reads
   * `providerSessionId` to record the provider session and the device, when the session has one, to
   * address the rented device from then on. `viewerUrl` is the session's Revyl page, when Revyl has
   * one this runtime's user can open.
   */
  private allocationResult(
    session: Readonly<{ sessionId: string; runId?: string; device?: DeviceInfo }>,
  ): Record<string, unknown> {
    const viewerUrl = this.viewerUrl(session.sessionId);
    return {
      revylRunId: session.runId,
      providerSessionId: session.sessionId,
      ...(viewerUrl === undefined ? {} : { viewerUrl }),
      ...(session.device === undefined ? {} : { device: session.device }),
    };
  }

  /**
   * Ends the lease's session, or throws so the daemon keeps the release pending and retries it. A
   * device Revyl still holds is never reported as released.
   */
  private async release(lease: DeviceLease): Promise<Record<string, unknown> | undefined> {
    if (lease.leaseProvider !== this.provider || !platformForRevylLeaseBackend(lease.backend)) {
      return undefined;
    }
    const released = await this.leases.release(lease.leaseId);
    if (released === undefined) return undefined;
    this.rememberSession(lease.leaseId, released.handle.sessionId);
    return this.allocationResult(released.session ?? released.handle);
  }

  private sessionForDevice(device: DeviceInfo): RevylSession | undefined {
    const parsed = parseRevylDeviceId(device.id);
    if (!parsed) return undefined;
    const session = this.leases.live(parsed.leaseId);
    return session?.platform === parsed.platform ? session : undefined;
  }
}

/**
 * What Revyl supplies to the lease table. A session is stopped by the id this runtime issued for its
 * lease, so that id is also what a lease this process never started is recovered by.
 */
function createRevylLeaseDriver(
  client: RevylClient,
  diagnostics: RevylRuntimeOptions['diagnostics'],
): ProviderLeaseDriver<RevylSession, RevylRentedSession, RevylLeaseRequest> {
  /** The idle-clock refresh of each ready session, by session id, ended before its `/stop`. */
  const keepAlives = new Map<string, () => void>();
  const submittedKeys = new WeakMap<DeviceLease, string>();
  return {
    startTimeoutMs: REVYL_ALLOCATION_TIMEOUT_MS,
    // Wait for `start_device` to name its session before attempting live release. An earlier stop can
    // report "already gone" while the start is still in progress.
    start: async (lease, { selection, rental }, control) => {
      const started = await startRevylSession(client, lease, {
        sessionId: rental ? randomUUID() : revylSessionIdForLease(lease.leaseId),
        platform: selection.platform,
        appUrl: selection.appUrl,
        deviceModel: selection.deviceModel,
        osVersion: selection.osVersion,
        // The table aborts this once no caller waits or the lease is ending; Revyl bounds `start_device`
        // and readiness with its own budgets, which `REVYL_ALLOCATION_TIMEOUT_MS` covers.
        signal: control.signal,
        beforeCreate:
          rental &&
          ((sessionId) => {
            rental.beforeCreate(sessionId);
            submittedKeys.set(lease, sessionId);
          }),
        onRented: (rented) => {
          control.rented(rented);
          rental?.rented(rented.sessionId);
        },
      });
      if (started.status === 'failed') return started;
      const { runId, sessionId } = started.session;
      keepAlives.set(sessionId, keepRevylSessionAlive(client, runId, diagnostics));
      return {
        status: 'ready',
        session: started.session,
        handle: { runId, sessionId, state: 'confirmed' },
      };
    },
    stop: async (handle) => {
      keepAlives.get(handle.sessionId)?.();
      keepAlives.delete(handle.sessionId);
      try {
        await stopRevylSession(client, handle.sessionId);
      } catch (error) {
        if (handle.state === 'submitted' || !isRevylSessionGone(error)) throw error;
      }
    },
    handleKey: (handle) => handle.sessionId,
    findByLease: async (lease) => ({
      sessionId: revylSessionIdForLease(lease.leaseId),
      state: 'legacy',
    }),
    shuttingDown: (lease) => shuttingDownDuring(lease.leaseId, 'allocate'),
    releasing: (lease) =>
      new AppError('COMMAND_FAILED', `Revyl lease ${lease.leaseId} is being released.`, {
        reason: REVYL_RUNTIME_REASONS.leaseReleasing.reason,
        leaseId: lease.leaseId,
        hint: 'Run open again; it allocates a new lease and rents a fresh device.',
      }),
    gaveUp: (lease, caller, budgetMs, rented) =>
      revylCallerGaveUp(
        revylLeasePlatform(lease),
        caller,
        budgetMs,
        rented?.sessionId ?? submittedKeys.get(lease) ?? revylSessionIdForLease(lease.leaseId),
      ),
    cleanupPending: (unconfirmed, scope, cause) =>
      revylCleanupPending(
        unconfirmed.map((stop) => ({
          ...(stop.handle ?? { sessionId: revylSessionIdForLease(stop.leaseId) }),
          failure: errorMessage(stop.cause),
        })),
        revylCleanupDetails(scope),
        cause,
      ),
  };
}

/**
 * The lease driver of an attached runtime. A start binds the lease to a session another owner
 * started, and a stop only frees the session for the next lease. One lease holds it at a time.
 *
 * The idle-clock refresh belongs to the attachment, not to a lease: a local lease ends after a few
 * idle minutes, and Revyl would end the device after its own idle limit, before the session's end.
 * So the refresh starts at the first attach and runs until `endsAt` or `end`.
 */
function createAttachedRevylLeaseDriver(
  client: RevylActionClient,
  sessionId: string,
  endsAt: number,
  diagnostics: RevylRuntimeOptions['diagnostics'],
): {
  driver: ProviderLeaseDriver<RevylSession, RevylRentedSession, RevylLeaseRequest>;
  end: () => void;
} {
  const handle: RevylRentedSession = {
    runId: sessionId,
    sessionId: sessionId,
    state: 'confirmed',
  };
  let holder: { leaseId: string } | undefined;
  let keepAlive: (() => void) | undefined;
  let ended = false;
  const end = () => {
    ended = true;
    keepAlive?.();
    keepAlive = undefined;
  };
  const keepAttachmentAlive = () => {
    if (keepAlive !== undefined || ended) return;
    const remainingMs = endsAt - Date.now();
    if (remainingMs <= 0) return;
    const stopRefresh = keepRevylSessionAlive(client, sessionId, diagnostics);
    const deadline = setTimeout(end, remainingMs);
    deadline.unref();
    keepAlive = () => {
      clearTimeout(deadline);
      stopRefresh();
    };
  };
  const driver: ProviderLeaseDriver<RevylSession, RevylRentedSession, RevylLeaseRequest> = {
    startTimeoutMs: ATTACH_TIMEOUT_MS,
    handleKey: (rented) => rented.sessionId,
    shuttingDown: (lease) => shuttingDownDuring(lease.leaseId, 'allocate'),
    releasing: (lease) =>
      new AppError('COMMAND_FAILED', `Revyl lease ${lease.leaseId} is being released.`, {
        reason: REVYL_RUNTIME_REASONS.leaseReleasing.reason,
        leaseId: lease.leaseId,
        hint: 'Run the command again; it binds a new lease to the same session.',
      }),
    gaveUp: (lease, caller, budgetMs) =>
      revylCallerGaveUp(revylLeasePlatform(lease), caller, budgetMs, sessionId),
    // A stop only frees the session, so it never leaves a rental unconfirmed.
    cleanupPending: (unconfirmed, scope, cause) =>
      revylCleanupPending(
        unconfirmed.map((stop) => ({ ...handle, failure: errorMessage(stop.cause) })),
        revylCleanupDetails(scope),
        cause,
      ),
    start: async (lease, { selection }, control) => {
      if (holder !== undefined && holder.leaseId !== lease.leaseId) {
        return {
          status: 'failed',
          error: new AppError('DEVICE_IN_USE', 'Another lease holds this attached Revyl session.', {
            leaseId: lease.leaseId,
          }),
        };
      }
      // Held before the read, so a concurrent start for another lease is refused rather than racing.
      const claim = { leaseId: lease.leaseId };
      holder = claim;
      const started = await attachRevylSession(client, lease, {
        platform: selection.platform,
        sessionId,
        signal: control.signal,
      });
      if (started.status === 'failed') {
        if (holder === claim) holder = undefined;
        return started;
      }
      keepAttachmentAlive();
      return { status: 'ready', session: started.session, handle };
    },
    stop: async () => {
      holder = undefined;
    },
    findByLease: async () => handle,
  };
  return { driver, end };
}

/** How many released leases keep their session id for `artifacts`; the `viewerUrl` from `close` outlives them. */
const REMEMBERED_SESSIONS = 64;

/** One `health` read binds an attached session, so its start needs no rental budget. */
const ATTACH_TIMEOUT_MS = 60_000;

/** Which lease or drain a cleanup report belongs to; a failed start's report names its session only. */
function revylCleanupDetails(scope: ProviderLeaseCleanupScope): Record<string, unknown> {
  switch (scope.route) {
    case 'shutdown':
      return { operation: 'shutdown' };
    case 'start':
      return {};
    case 'release':
    case 'recover':
      return { leaseId: scope.leaseId };
  }
}

/** The platform of a lease the runtime already admitted as Revyl's. */
function revylLeasePlatform(lease: DeviceLease): RevylPlatform {
  const platform = platformForRevylLeaseBackend(lease.backend);
  if (platform === undefined) {
    throw new AppError('UNSUPPORTED_OPERATION', 'Revyl cannot serve this lease.', {
      leaseId: lease.leaseId,
      leaseProvider: lease.leaseProvider,
      leaseBackend: lease.backend,
    });
  }
  return platform;
}

/**
 * The caller's own patience, read from the lease context it arrived with. The lease table cuts its
 * deadline to `REVYL_ALLOCATION_TIMEOUT_MS`.
 */
function revylCallerBudget(context?: LeaseLifecycleContext): RevylCallerBudget {
  return {
    ...(context?.signal === undefined ? {} : { signal: context.signal }),
    ...(context?.deadline === undefined ? {} : { deadline: context.deadline }),
  };
}

/** Recovery and lifecycle calls arrive for one provider's lease; anything else is a routing bug. */
function requireRevylLease(lease: DeviceLease, operation: 'recover' | 'release'): void {
  if (lease.leaseProvider === REVYL_PROVIDER && platformForRevylLeaseBackend(lease.backend)) return;
  throw new AppError('UNSUPPORTED_OPERATION', `Revyl cannot ${operation} this expired lease.`, {
    leaseId: lease.leaseId,
    leaseProvider: lease.leaseProvider,
    leaseBackend: lease.backend,
  });
}

function shuttingDownDuring(leaseId: string, operation: string): AppError {
  return new AppError('COMMAND_FAILED', `The Revyl runtime is shutting down.`, {
    reason: REVYL_RUNTIME_REASONS.runtimeShuttingDown.reason,
    operation,
    leaseId,
    hint: 'Retry the command; the daemon is ending the sessions it holds.',
  });
}

async function loadRevylPlatformRuntime(
  runtime: RevylRuntimeImplementation,
  runtimeInstance: string,
  host: PlatformRuntimeHost,
): Promise<PlatformRuntimeOwner> {
  const { createRevylPlatformRuntimeOwner } = await import('./platform-runtime.ts');
  return createRevylPlatformRuntimeOwner({
    host,
    runtimeInstance,
    ownsDevice: (device) => runtime.ownsDevice(device),
    hasLiveSession: (device) => runtime.hasLiveSession(device),
    getInteractor: (device, runner) => runtime.getInteractor(device, runner),
    getDeploymentSession: (device) => runtime.getDeploymentSession(device),
  });
}
