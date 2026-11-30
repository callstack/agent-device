import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';

const MAX_IN_FLIGHT_RPC_BODIES = 32;
const MAX_IN_FLIGHT_RPC_BODY_BYTES = 128 * 1024 * 1024;
const RPC_INGRESS_REASONS = {
  // Too many proxy RPC requests or aggregate body bytes are in flight through dispatch.
  capacityExceeded: { reason: 'PROXY_RPC_BODY_CAPACITY_EXCEEDED' },
} as const satisfies ReasonTable<'proxy RPC ingress'>;

function capacityError(): AppError {
  return new AppError('COMMAND_FAILED', 'Proxy RPC ingress capacity exceeded', {
    reason: RPC_INGRESS_REASONS.capacityExceeded.reason,
    retriable: true,
  });
}

/** Holds the body bytes until the caller finishes authentication and dispatch. */
export function createRpcBodyBudget(): {
  read(request: Request, maxBodyBytes: number): Promise<{ body: string; release: () => void }>;
} {
  let active = 0;
  let totalBytes = 0;
  return {
    async read(request, maxBodyBytes) {
      if (active >= MAX_IN_FLIGHT_RPC_BODIES) {
        void request.body?.cancel().catch(() => {});
        throw capacityError();
      }
      active += 1;
      let ownedBytes = 0;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active -= 1;
        totalBytes -= ownedBytes;
      };
      try {
        if (!request.body) return { body: '', release };
        const reader = request.body.getReader();
        const chunks: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await awaitWithSignal(reader.read(), request.signal, () => {
            void reader.cancel().catch(() => {});
            return createRequestCanceledError(undefined, request.signal.reason);
          });
          if (done) break;
          if (ownedBytes + value.byteLength > maxBodyBytes) {
            await reader.cancel();
            throw new AppError('INVALID_ARGS', 'Proxy request body is too large.');
          }
          if (totalBytes + value.byteLength > MAX_IN_FLIGHT_RPC_BODY_BYTES) {
            await reader.cancel();
            throw capacityError();
          }
          ownedBytes += value.byteLength;
          totalBytes += value.byteLength;
          chunks.push(value);
        }
        return { body: Buffer.concat(chunks).toString('utf8'), release };
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}
