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
  flags?: { metroReverse?: boolean };
  runtime?: SessionRuntimeHints;
  start?: StartMetroForward;
};

function requestedForwardPort({ device, provider, flags, runtime }: MetroForwardInput) {
  if (flags?.metroReverse !== true || runtime?.metroHost !== 'localhost') return undefined;
  return device.platform === 'android' || provider ? runtime.metroPort : undefined;
}

export async function planMetroForward(params: MetroForwardInput) {
  const { device, start } = params;
  const previous = params.session?.metroForward;
  const deviceId = device.id;
  await params.store.retryMetroCleanup(deviceId);
  const port = requestedForwardPort(params);
  const sameDevice = previous?.deviceId === deviceId && !previous.closed;
  let created: Forward | undefined;
  if (port !== undefined) {
    if (!start)
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The selected device cannot forward local Metro. Specify a reachable --metro-host or use --no-metro-reverse.',
      );
    if (!sameDevice || previous.port !== port) {
      if (sameDevice && isIosFamily(device)) await previous.close();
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
    routePort: port ?? (sameDevice ? previous.port : undefined),
    report: port === undefined ? {} : { metroForwardedPort: port },
    async finish(replace: boolean) {
      if (sameDevice && !created && (port !== undefined || !replace)) return previous;
      await previous?.close();
      return created;
    },
    commit() {
      created = undefined;
    },
    async releaseUncommitted(primary?: unknown) {
      if (!created) return;
      try {
        await created.close();
      } catch (error) {
        params.store.deferMetroCleanup(created);
        if (primary === undefined) throw error;
        const failure = asAppError(primary);
        failure.details = { ...failure.details, metroCleanupError: asAppError(error).message };
        throw failure;
      }
    },
  };
}
