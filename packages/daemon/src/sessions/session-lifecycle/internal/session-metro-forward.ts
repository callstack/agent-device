import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import type { SessionState } from '../../../core/session-state.ts';
import { AppError } from '@agent-device/kernel/errors';

type Forward = NonNullable<SessionState['metroForward']>;

export function planMetroForward(previous: Forward | undefined, port: number | undefined) {
  let active = previous?.closed ? undefined : previous;
  let committed = false;
  let started = false;
  let created: Forward | undefined;
  const release = async () => {
    await active?.close();
    active = undefined;
  };
  const request: OpenApplicationInput['metroForward'] =
    port === undefined
      ? undefined
      : {
          port,
          async start(create) {
            started = true;
            if (active?.port === port) return;
            await release();
            const close = await create();
            let closed = false;
            active = {
              port,
              get closed() {
                return closed;
              },
              close: async () => {
                if (closed) return;
                await close();
                closed = true;
              },
            };
            created = active;
          },
        };
  return {
    request,
    async finish(replace: boolean) {
      if (request && (!started || active?.port !== request.port))
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'The selected device cannot forward local Metro. Specify a reachable --metro-host or use --no-metro-reverse.',
        );
      if (!request && replace) await release();
      return active;
    },
    commit() {
      committed = true;
    },
    async [Symbol.asyncDispose]() {
      if (!committed) await created?.close();
    },
  };
}
