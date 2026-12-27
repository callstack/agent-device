import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { isDeepLinkTarget, localhostUrlPort } from '@agent-device/contracts/command';
import {
  RUNTIME_HINT_WRITE_REASONS,
  type RuntimeHintsApplicationInput,
  type RuntimeHintWriteReason,
  type StartMetroForward,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type { SessionMetroRoutes, SessionRuntimeHints } from '../../../core/session-state.ts';
import type { SessionOpenRequest, SessionStore } from '../../../core/session-store.ts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';

const METRO_FORWARD_REASONS = {
  // A failed open lost the previous Metro tunnel. If the failure already has a reason,
  // metroRouteReason identifies the loss. lostPort and requestedPort name the two ports.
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

function inheritedForwardPort(
  { replace, storedOptOut, metroReverse, runtime }: MetroForwardInput,
  current: SessionMetroRoutes | undefined,
) {
  if (replace || storedOptOut || metroReverse === false || runtime?.bundleUrl) return undefined;
  if (runtime?.metroHost !== 'localhost' || runtime.metroPort !== current?.activePort)
    return undefined;
  return runtime.metroPort;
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

const REACT_NATIVE_DEFAULT_METRO_PORT = 8081;
type ApplyRuntimeHints = (input: RuntimeHintsApplicationInput) => Promise<void>;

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

function lostRouteError(
  failure: { code: string; message: string; details?: Record<string, unknown> },
  lostPort: number,
  requestedPort: number | undefined,
) {
  const loss = METRO_FORWARD_REASONS.replacementLost.reason;
  return new AppError(failure.code, failure.message, {
    ...failure.details,
    ...(failure.details?.reason == null ? { reason: loss } : { metroRouteReason: loss }),
    lostPort,
    requestedPort,
  });
}

async function prepareMetroRoute(
  { device, start }: MetroForwardInput,
  current: SessionMetroRoutes | undefined,
  port: number | undefined,
): Promise<{ created?: SessionMetroRoutes; lostPort?: number }> {
  if (port === undefined) return {};
  if (!start)
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'The selected device cannot forward local Metro. Specify a reachable --metro-host or use --no-metro-reverse.',
    );
  if (current?.releases.has(port)) return {};

  // The provider tunnel must unbind before it can bind a different port.
  const tunnel = isIosFamily(device) ? current : undefined;
  const lostPort = tunnel?.activePort;
  await tunnel?.close();
  try {
    const release = await start(port);
    return { created: metroRoutes(device.id, port, new Map([[port, release]])), lostPort };
  } catch (error) {
    if (lostPort !== undefined) throw lostRouteError(asAppError(error), lostPort, port);
    throw error;
  }
}

export async function planMetroForward(params: MetroForwardInput) {
  const { device, previous } = params;
  const deviceId = device.id;
  await params.store.retryMetroCleanup(deviceId);
  const current = previous?.deviceId === deviceId ? previous : undefined;
  const port = requestedForwardPort(params);
  const launch = launchEndpoint(params);
  const urlPort =
    launch.port !== undefined && current?.releases.has(launch.port) ? launch.port : undefined;
  const activePort = port ?? (params.replace ? urlPort : current?.activePort);
  const defaultForward =
    (port ?? inheritedForwardPort(params, current)) === REACT_NATIVE_DEFAULT_METRO_PORT;
  let { created, lostPort } = await prepareMetroRoute(params, current, port);
  let retirement = current ? undefined : previous;
  const report: {
    metroForwardedPort?: number;
    metroPreferencesNotWritten?: { reason: RuntimeHintWriteReason };
  } = port === undefined ? {} : { metroForwardedPort: port };
  return {
    routePort: urlPort ?? launch.manual ?? activePort,
    report,
    /** A forward on the app's default Metro port needs no dev-server preferences when run-as is unavailable. */
    skipDefaultPortPreferences(
      apply: ApplyRuntimeHints | undefined,
    ): ApplyRuntimeHints | undefined {
      const { reason } = RUNTIME_HINT_WRITE_REASONS.androidRunAsUnavailable;
      return (
        apply &&
        (async (input) => {
          try {
            await apply(input);
          } catch (error) {
            const refused = (error as Partial<AppError> | null)?.details?.reason === reason;
            if (!refused || !defaultForward) throw error;
            report.metroPreferencesNotWritten = { reason };
          }
        })
      );
    },
    finish() {
      if (!current?.releases.size) return created;
      const old = current.activePort;
      if (old === activePort) return current;
      const published = new Map([...current.releases, ...(created?.releases ?? [])]);
      const keepForUrl = old === urlPort && device.platform === 'android';
      if (old !== undefined && !keepForUrl) {
        published.delete(old);
        // Deferred cleanup must never own a URL port retained by the published session.
        retirement = metroRoutes(deviceId, old, new Map([[old, () => current.close(old)]]));
      }
      return published.size ? metroRoutes(deviceId, activePort, published) : undefined;
    },
    async commit() {
      created = undefined;
      lostPort = undefined;
      if (!retirement) return;
      try {
        await retirement.close();
      } catch {
        params.store.deferMetroCleanup(retirement);
      }
    },
    async releaseUncommitted(primary?: unknown, refusal?: DaemonResponse) {
      if (!created) return;
      const refused = refusal && !refusal.ok ? refusal.error : undefined;
      const failure = refused ?? (primary !== undefined ? asAppError(primary) : undefined);
      try {
        await created.close();
      } catch (error) {
        params.store.deferMetroCleanup(created);
        if (!failure) throw error;
        failure.details = { ...failure.details, metroCleanupError: asAppError(error).message };
        if (!refused && lostPort === undefined) throw failure;
      }
      if (lostPort !== undefined && failure) throw lostRouteError(failure, lostPort, port);
    },
  };
}
