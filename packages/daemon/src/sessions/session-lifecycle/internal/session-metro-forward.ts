import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { isDeepLinkTarget, localhostUrlPort } from '@agent-device/contracts/command';
import type { StartMetroForward } from '@agent-device/contracts/application-lifecycle-runtime';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type {
  SessionMetroRoute,
  SessionRuntimeHints,
  SessionState,
} from '../../../core/session-state.ts';
import type { SessionOpenRequest, SessionStore } from '../../../core/session-store.ts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import { AppError, asAppError } from '@agent-device/kernel/errors';

function isNestedMetroPort(req: SessionOpenRequest) {
  const { metroPort, metroHost, bundleUrl } = req.runtime ?? {};
  return (
    (req.flags?.metroReverse === false ||
      req.internal?.replayPlanStep ||
      req.internal?.executionPlan) &&
    metroPort !== undefined &&
    !metroHost &&
    !bundleUrl
  );
}

export async function admitOpenMetro(
  req: SessionOpenRequest,
  services: DaemonPlatformServices,
  root: string,
): Promise<SessionOpenRequest> {
  const { metroPort, metroHost, bundleUrl } = req.runtime ?? {};
  const intent = req.flags?.metroReverse;
  if (req.internal?.publicNetworkOnly) {
    if (intent === true)
      throw new AppError('INVALID_ARGS', 'Automatic Metro forwarding requires a local daemon.');
    return req;
  }
  if (intent !== true && !isNestedMetroPort(req)) return req;
  if (metroPort === undefined || bundleUrl || (metroHost && metroHost !== 'localhost'))
    throw new AppError('INVALID_ARGS', 'Automatic forwarding requires a local Metro port.');
  const callerRoot = req.meta?.metroProjectRoot;
  await services.requireLocalMetro(metroPort, typeof callerRoot === 'string' ? callerRoot : root);
  return {
    ...req,
    internal: { ...req.internal, verifiedLocalMetro: true },
    flags: { ...req.flags, metroReverse: intent ?? true },
    runtime: { ...req.runtime, metroHost: 'localhost' },
  };
}

type Forward = NonNullable<SessionState['metroForward']>;

type MetroForwardInput = {
  store: SessionStore;
  session?: Pick<SessionState, 'metroForward'>;
  device: DeviceInfo;
  provider: boolean;
  replace: boolean;
  storedOptOut?: boolean;
  positionals?: readonly string[];
  flags?: { metroReverse?: boolean };
  runtime?: SessionRuntimeHints;
  start?: StartMetroForward;
};

function requestedForwardPort({ device, provider, flags, runtime }: MetroForwardInput) {
  if (flags?.metroReverse !== true || runtime?.metroHost !== 'localhost') return undefined;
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
      (params.flags?.metroReverse === false || inherited) && local && !runtime?.bundleUrl
        ? runtime?.metroPort
        : undefined,
  };
}

function liveRoutes(current: Forward | undefined) {
  if (!current) return [];
  const routes = 'routes' in current ? current.routes : [current];
  return routes.filter((route) => !route.closed);
}

function routePlan(
  params: MetroForwardInput,
  previous: Forward | undefined,
  port: number | undefined,
) {
  const launch = launchEndpoint(params);
  const current = previous?.deviceId === params.device.id ? previous : undefined;
  const live = liveRoutes(current);
  const forUrl = live.find((route) => route.port === launch.port);
  const activePort = port ?? (params.replace ? forUrl?.port : current?.port);
  const retained = live.find((route) => route.port === activePort);
  const urls = live.filter(
    (route) =>
      route !== retained &&
      (route.port !== current?.port || (route === forUrl && params.device.platform === 'android')),
  );
  const retire = current
    ? live.find((route) => route !== retained && !urls.includes(route))
    : previous;
  return {
    retained,
    urls,
    retire,
    routePort: forUrl?.port ?? launch.manual ?? port ?? retained?.port,
  };
}

function sessionRoutes(
  deviceId: string,
  active: SessionMetroRoute | undefined,
  urls: SessionMetroRoute[],
): Forward | undefined {
  if (!urls.length) return active;
  const routes = active ? [active, ...urls] : urls;
  return {
    deviceId,
    port: active?.port,
    routes,
    get closed() {
      return routes.every((route) => route.closed);
    },
    async close() {
      const outcomes = await Promise.allSettled(routes.map((route) => route.close()));
      const failure = outcomes.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    },
  };
}

function metroRoute(
  deviceId: string,
  port: number,
  release: () => Promise<void>,
): SessionMetroRoute {
  let closed = false;
  return {
    deviceId,
    port,
    get closed() {
      return closed;
    },
    async close() {
      if (closed) return;
      await release();
      closed = true;
    },
  };
}

export async function planMetroForward(params: MetroForwardInput) {
  const { device, start } = params;
  const previous = params.session?.metroForward;
  const deviceId = device.id;
  await params.store.retryMetroCleanup(deviceId);
  const port = requestedForwardPort(params);
  const { retained, urls, retire, routePort } = routePlan(params, previous, port);
  let created: SessionMetroRoute | undefined;
  if (port !== undefined) {
    if (!start)
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The selected device cannot forward local Metro. Specify a reachable --metro-host or use --no-metro-reverse.',
      );
    if (!retained) {
      if (previous?.deviceId === deviceId && isIosFamily(device)) await previous.close();
      created = metroRoute(deviceId, port, await start(port));
    }
  }
  return {
    routePort,
    report: port === undefined ? {} : { metroForwardedPort: port },
    async finish() {
      await retire?.close();
      return sessionRoutes(deviceId, retained ?? created, urls);
    },
    commit() {
      created = undefined;
    },
    async releaseUncommitted(primary?: unknown, refusal?: DaemonResponse) {
      if (!created) return;
      try {
        await created.close();
      } catch (error) {
        params.store.deferMetroCleanup(created);
        if (refusal && !refusal.ok) {
          refusal.error.details = {
            ...refusal.error.details,
            metroCleanupError: asAppError(error).message,
          };
          return;
        }
        if (primary === undefined) throw error;
        const failure = asAppError(primary);
        failure.details = { ...failure.details, metroCleanupError: asAppError(error).message };
        throw failure;
      }
    },
  };
}
