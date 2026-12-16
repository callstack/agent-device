import type { DaemonResponse } from '@agent-device/kernel/contracts';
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
    (req.internal?.replayPlanStep || req.internal?.executionPlan) &&
    metroPort !== undefined &&
    !metroHost &&
    !bundleUrl;
  if (intent !== true && !nestedPort) return req;
  if (metroPort === undefined || bundleUrl || (metroHost && metroHost !== 'localhost'))
    throw new AppError('INVALID_ARGS', 'Automatic forwarding requires a local Metro port.');
  await services.requireLocalMetro(metroPort, root);
  return {
    ...req,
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
  positionals?: readonly string[];
  flags?: { metroReverse?: boolean };
  runtime?: SessionRuntimeHints;
  start?: StartMetroForward;
};

function requestedForwardPort({ device, provider, flags, runtime }: MetroForwardInput) {
  if (flags?.metroReverse !== true || runtime?.metroHost !== 'localhost') return undefined;
  return device.platform === 'android' || provider ? runtime.metroPort : undefined;
}

function retainedRoute(
  params: MetroForwardInput,
  previous: Forward | undefined,
  port: number | undefined,
) {
  if (!previous || previous.closed || previous.deviceId !== params.device.id) return undefined;
  if (port !== undefined) return previous.port === port ? previous : undefined;
  if (!params.replace) return previous;
  const [target, appUrl] = params.positionals ?? [];
  const url = URL.parse(appUrl ?? target ?? '') ?? URL.parse(params.runtime?.launchUrl ?? '');
  if (
    url &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    Number(url.port) === previous.port
  )
    return previous;
  return undefined;
}

function optedOutPort({ runtime, flags }: MetroForwardInput) {
  if (flags?.metroReverse !== false || runtime?.bundleUrl) return undefined;
  return runtime?.metroHost === 'localhost' || runtime?.metroHost === '127.0.0.1'
    ? runtime.metroPort
    : undefined;
}

export async function planMetroForward(params: MetroForwardInput) {
  const { device, start } = params;
  const previous = params.session?.metroForward;
  const deviceId = device.id;
  await params.store.retryMetroCleanup(deviceId);
  const port = requestedForwardPort(params);
  const retained = retainedRoute(params, previous, port);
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
        async close() {
          if (closed) return;
          await close();
          closed = true;
        },
      };
    }
  }
  return {
    routePort: port ?? retained?.port ?? optedOutPort(params),
    report: port === undefined ? {} : { metroForwardedPort: port },
    async finish() {
      if (retained) return retained;
      await previous?.close();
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
