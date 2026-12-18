import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { isDeepLinkTarget, localhostUrlPort } from '@agent-device/contracts/command';
import type { StartMetroForward } from '@agent-device/contracts/application-lifecycle-runtime';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type { SessionMetroRoutes, SessionRuntimeHints } from '../../../core/session-state.ts';
import type { SessionOpenRequest, SessionStore } from '../../../core/session-store.ts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';

const METRO_FORWARD_REASONS = {
  // A single-route transport owns one route for the session, so its replacement closed the previous
  // forward before the new route existed and the open then failed; the open reports the route it lost.
  replacementLost: { reason: 'metro_route_replacement_lost', commands: ['open'] },
} as const satisfies ReasonTable<'metro'>;

function localMetroPort({ runtime, flags, internal }: SessionOpenRequest) {
  const { metroPort, metroHost, bundleUrl } = runtime ?? {};
  const intent = flags?.metroReverse;
  if (internal?.publicNetworkOnly) {
    if (intent === true)
      throw new AppError('INVALID_ARGS', 'Automatic Metro forwarding requires a local daemon.');
    return undefined;
  }
  if (intent === true) {
    if (metroPort === undefined || bundleUrl || (metroHost && metroHost !== 'localhost'))
      throw new AppError('INVALID_ARGS', 'Automatic forwarding requires a local Metro port.');
    return metroPort;
  }
  if (metroHost || bundleUrl) return undefined;
  return intent === false || internal?.replayPlanStep || internal?.executionPlan
    ? metroPort
    : undefined;
}

export async function admitOpenMetro(
  req: SessionOpenRequest,
  services: DaemonPlatformServices,
  root: string,
): Promise<SessionOpenRequest> {
  const metroPort = localMetroPort(req);
  if (metroPort === undefined) return req;
  const callerRoot = req.meta?.metroProjectRoot;
  await services.requireLocalMetro(metroPort, typeof callerRoot === 'string' ? callerRoot : root);
  return {
    ...req,
    internal: { ...req.internal, verifiedLocalMetro: true },
    flags: { ...req.flags, metroReverse: req.flags?.metroReverse ?? true },
    runtime: { ...req.runtime, metroHost: 'localhost' },
  };
}

type MetroForwardInput = {
  store: SessionStore;
  /** The session address a replacement failure clears its stale route record from (#5682). */
  session?: string;
  previous?: SessionMetroRoutes;
  device: DeviceInfo;
  provider: boolean;
  replace: boolean;
  storedOptOut?: boolean;
  positionals?: readonly string[];
  metroReverse?: boolean;
  runtime?: SessionRuntimeHints;
  start?: StartMetroForward;
};

function requestedForwardPort({ device, provider, metroReverse, runtime }: MetroForwardInput) {
  if (metroReverse !== true || runtime?.metroHost !== 'localhost') return undefined;
  return device.platform === 'android' || provider ? runtime.metroPort : undefined;
}

function launchEndpoint(params: MetroForwardInput) {
  const [target, appUrl] = params.positionals ?? [];
  const explicit = appUrl ?? (isDeepLinkTarget(target ?? '') ? target : undefined);
  const runtime = params.runtime;
  const inherited = !params.replace && params.storedOptOut && !explicit;
  const local = runtime?.metroHost === 'localhost' || runtime?.metroHost === '127.0.0.1';
  return {
    port: localhostUrlPort(explicit ?? runtime?.launchUrl),
    manual:
      (params.metroReverse === false || inherited) && local && !runtime?.bundleUrl
        ? runtime?.metroPort
        : undefined,
  };
}

function metroRoutes(
  deviceId: string,
  activePort: number | undefined,
  releases: Map<number, () => Promise<void>>,
): SessionMetroRoutes {
  async function release(port: number) {
    await releases.get(port)?.();
    releases.delete(port);
  }
  return {
    deviceId,
    get activePort() {
      return activePort !== undefined && releases.has(activePort) ? activePort : undefined;
    },
    releases,
    async close(port) {
      if (port !== undefined) return release(port);
      const outcomes = await Promise.allSettled([...releases.keys()].map(release));
      const failure = outcomes.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    },
  };
}

/**
 * #5682: the typed outcome a single-route replacement failure carries. The swap closed the
 * previous forward before the new route existed and the open then failed, so the session holds
 * neither route: the error names the route the open lost and keeps the open's own code and
 * message. The launch already ran, so no `dispatched` disclosure narrows this error.
 */
function lostRouteError(
  failure: { code: string; message: string; details?: Record<string, unknown> },
  lostPort: number,
  requestedPort: number | undefined,
) {
  return new AppError(failure.code, failure.message, {
    ...failure.details,
    reason: METRO_FORWARD_REASONS.replacementLost.reason,
    lostPort,
    requestedPort,
  });
}

export async function planMetroForward(params: MetroForwardInput) {
  const { device, start, previous } = params;
  const deviceId = device.id;
  await params.store.retryMetroCleanup(deviceId);
  const current = previous?.deviceId === deviceId ? previous : undefined;
  const port = requestedForwardPort(params);
  const launch = launchEndpoint(params);
  const urlPort =
    launch.port !== undefined && current?.releases.has(launch.port) ? launch.port : undefined;
  const activePort = port ?? (params.replace ? urlPort : current?.activePort);
  let created: SessionMetroRoutes | undefined;
  // #5682: a single-route transport (an iOS-family tunnel) holds one route for the session, so its
  // replacement must close the previous forward before the new one starts. When that swap happens
  // and the open then fails, the session holds neither route: the open reports the route it lost.
  // A multi-route transport (adb reverse) keeps every route: its replaced port retires only when
  // the open commits, so a failed publication leaves the previous route active.
  const singleRoute = isIosFamily(device);
  let lostPort: number | undefined;
  let retiredPort: number | undefined;
  if (port !== undefined) {
    if (!start)
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The selected device cannot forward local Metro. Specify a reachable --metro-host or use --no-metro-reverse.',
      );
    if (!current?.releases.has(port)) {
      if (singleRoute && current) {
        lostPort = current.activePort;
        await current.close();
      }
      created = metroRoutes(deviceId, port, new Map([[port, await start(port)]]));
    }
  }
  return {
    routePort: urlPort ?? launch.manual ?? activePort,
    report: port === undefined ? {} : { metroForwardedPort: port },
    /**
     * Builds the route the open publishes. A multi-route replacement closes the old port only
     * through {@link commit}, so a failed open — at publication or after — leaves the old route
     * active instead of having released both routes (#5682).
     */
    async finish() {
      if (!current) await previous?.close();
      if (!current?.releases.size) return created;
      const old = current.activePort;
      if (old === activePort) return current;
      const keepForUrl = old === urlPort && device.platform === 'android';
      if (old !== undefined && !keepForUrl && singleRoute) await current.close(old);
      if (old !== undefined && !keepForUrl) retiredPort = old;
      if (!current.releases.size) return created;
      const published = new Map(current.releases);
      if (old !== undefined && !keepForUrl && !singleRoute) published.delete(old);
      return metroRoutes(deviceId, activePort, new Map([...published, ...(created?.releases ?? [])]));
    },
    /**
     * Retires the old port a multi-route replacement superseded. Only the committed open calls
     * this, so the retirement follows the record swap; a failed removal defers to the store's
     * retry cadence instead of failing the committed open.
     */
    async commit() {
      created = undefined;
      // A committed open keeps its replacement: the swap it made is the session's route now.
      lostPort = undefined;
      const retired = retiredPort;
      retiredPort = undefined;
      if (retired === undefined || !current) return;
      try {
        await current.close(retired);
      } catch {
        params.store.deferMetroCleanup(current);
      }
    },
    async releaseUncommitted(primary?: unknown, refusal?: DaemonResponse) {
      const refused = refusal && !refusal.ok ? refusal.error : undefined;
      // A failed open never reaches {@link commit}: the deferred retirement is cancelled, so the
      // session's retained previous route stays active (#5682).
      retiredPort = undefined;
      if (created) {
        try {
          await created.close();
        } catch (error) {
          params.store.deferMetroCleanup(created);
          if (!refused && primary === undefined) throw error;
          const failure = refused ?? asAppError(primary);
          failure.details = { ...failure.details, metroCleanupError: asAppError(error).message };
          // #5682: a failed rollback on a single-route swap still owes the lost-route report;
          // the deferred cleanup retries the replacement release.
          if (lostPort !== undefined && !refused)
            throw lostRouteError(failure, lostPort, port);
          if (!refused) throw failure;
        }
      }
      // #5682: a single-route swap already closed the previous route, so a failed open after it
      // left the session with neither route. Report the one the replacement lost, carrying the
      // open's own failure or refusal, and clear the session's stale record of the lost route so
      // close does not release it a second time.
      if (lostPort !== undefined) {
        const failure = refused ?? (primary !== undefined ? asAppError(primary) : undefined);
        if (!failure) return;
        if (params.session !== undefined) params.store.clearMetroRoute(params.session, lostPort);
        throw lostRouteError(failure, lostPort, port);
      }
    },
  };
}
