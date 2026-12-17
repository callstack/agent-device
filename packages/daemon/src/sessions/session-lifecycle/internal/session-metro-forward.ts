import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { isDeepLinkTarget, localhostUrlPort } from '@agent-device/contracts/command';
import type { StartMetroForward } from '@agent-device/contracts/application-lifecycle-runtime';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type { SessionMetroRoutes, SessionRuntimeHints } from '../../../core/session-state.ts';
import type { SessionOpenRequest, SessionStore } from '../../../core/session-store.ts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import { AppError, asAppError } from '@agent-device/kernel/errors';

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
  if (port !== undefined) {
    if (!start)
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The selected device cannot forward local Metro. Specify a reachable --metro-host or use --no-metro-reverse.',
      );
    if (!current?.releases.has(port)) {
      if (isIosFamily(device)) await current?.close();
      created = metroRoutes(deviceId, port, new Map([[port, await start(port)]]));
    }
  }
  return {
    routePort: urlPort ?? launch.manual ?? activePort,
    report: port === undefined ? {} : { metroForwardedPort: port },
    async finish() {
      if (!current) await previous?.close();
      if (!current?.releases.size) return created;
      const old = current.activePort;
      if (old === activePort) return current;
      const keepForUrl = old === urlPort && device.platform === 'android';
      if (old !== undefined && !keepForUrl) await current.close(old);
      if (!current.releases.size) return created;
      return metroRoutes(
        deviceId,
        activePort,
        new Map([...current.releases, ...(created?.releases ?? [])]),
      );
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
        const refused = refusal && !refusal.ok ? refusal.error : undefined;
        if (!refused && primary === undefined) throw error;
        const failure = refused ?? asAppError(primary);
        failure.details = { ...failure.details, metroCleanupError: asAppError(error).message };
        if (!refused) throw failure;
      }
    },
  };
}
