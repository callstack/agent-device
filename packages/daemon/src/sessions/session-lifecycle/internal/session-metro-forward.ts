import type { StartMetroForward } from '@agent-device/contracts/application-lifecycle-runtime';
import type { SessionState } from '../../../core/session-state.ts';
import { AppError } from '@agent-device/kernel/errors';

type Forward = NonNullable<SessionState['metroForward']>;

export async function planMetroForward(params: {
  previous?: Forward;
  deviceId: string;
  port?: number;
  start?: StartMetroForward;
  exclusive?: boolean;
}) {
  const { previous, deviceId, port, start } = params;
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
      if (sameDevice && params.exclusive) await previous.close();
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
    port,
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
