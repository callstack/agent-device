import type { StartMetroForward } from '@agent-device/contracts/application-lifecycle-runtime';
import { isIosFamily, type DeviceInfo } from '@agent-device/kernel/device';
import type { SessionRuntimeHints, SessionState } from '../../../core/session-state.ts';
import { AppError } from '@agent-device/kernel/errors';

type Forward = NonNullable<SessionState['metroForward']>;

type MetroForwardInput = {
  session?: Pick<SessionState, 'metroForward'>;
  device: DeviceInfo;
  provider: boolean;
  flags?: { metroReverse?: boolean };
  runtime?: SessionRuntimeHints;
  start?: StartMetroForward;
};

function requestedForwardPort({ device, provider, flags, runtime }: MetroForwardInput) {
  if (!flags?.metroReverse || runtime?.metroHost !== 'localhost') return undefined;
  return device.platform === 'android' || provider ? runtime.metroPort : undefined;
}

export async function planMetroForward(params: MetroForwardInput) {
  const { device, start } = params;
  const previous = params.session?.metroForward;
  const deviceId = device.id;
  const port = requestedForwardPort(params);
  const sameDevice = previous?.deviceId === deviceId && !previous.closed;
  let created: Forward | undefined;
  let committed = false;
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
    report: port === undefined ? {} : { metroForwardedPort: port },
    async finish(replace: boolean) {
      if (sameDevice && !created && (port !== undefined || !replace)) return previous;
      await previous?.close();
      return created;
    },
    commit() {
      committed = true;
    },
    async [Symbol.asyncDispose]() {
      if (!committed) await created?.close();
    },
  };
}
