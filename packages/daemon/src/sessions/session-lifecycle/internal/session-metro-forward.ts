import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { isDeepLinkTarget, localhostUrlPort } from '@agent-device/contracts/command';
import type { StartMetroForward } from '@agent-device/contracts/application-lifecycle-runtime';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type { SessionRuntimeHints, SessionState } from '../../../core/session-state.ts';
import type { SessionOpenRequest, SessionStore } from '../../../core/session-store.ts';
import type { DaemonPlatformServices } from '../../../core/platform-services.ts';
import { AppError, asAppError } from '@agent-device/kernel/errors';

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
  const nestedPort =
    (intent === false || req.internal?.replayPlanStep || req.internal?.executionPlan) &&
    metroPort !== undefined &&
    !metroHost &&
    !bundleUrl;
  if (intent !== true && !nestedPort) return req;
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

function routePlan(
  params: MetroForwardInput,
  previous: Forward | undefined,
  port: number | undefined,
) {
  const launch = launchEndpoint(params);
  const current =
    previous?.deviceId === params.device.id && !previous.closed ? previous : undefined;
  const forUrl = current && current.port === launch.port ? current : undefined;
  let retained = current;
  if (port !== undefined) retained = current?.port === port ? current : undefined;
  else if (params.replace) retained = forUrl;
  const transfer = forUrl && !retained && params.device.platform === 'android';
  return { retained, transfer, routePort: forUrl?.port ?? launch.manual ?? port ?? retained?.port };
}

export async function planMetroForward(params: MetroForwardInput) {
  const { device, start } = params;
  const previous = params.session?.metroForward;
  const deviceId = device.id;
  await params.store.retryMetroCleanup(deviceId);
  const port = requestedForwardPort(params);
  const { retained, transfer, routePort } = routePlan(params, previous, port);
  let created: Forward | undefined;
  if (port !== undefined) {
    if (!start)
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The selected device cannot forward local Metro. Specify a reachable --metro-host or use --no-metro-reverse.',
      );
    if (!retained) {
      if (previous?.deviceId === deviceId && isIosFamily(device)) await previous.close();
      const close = await start(port);
      let closed = false;
      created = {
        deviceId,
        port,
        get closed() {
          return closed;
        },
        async close(transfer) {
          if (closed) return;
          await close(transfer);
          closed = true;
        },
      };
    }
  }
  return {
    routePort,
    report: port === undefined ? {} : { metroForwardedPort: port },
    async finish() {
      if (retained) return retained;
      await previous?.close(transfer ? 'url' : undefined);
      return created;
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
