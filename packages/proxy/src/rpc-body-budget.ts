import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';

const MAX_IN_FLIGHT_RPC_BODY_BYTES = 128 * 1024 * 1024;
const RPC_INGRESS_REASONS = {
  // Proxy RPC request bodies exceed the aggregate buffered-byte limit.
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
  read(
    request: Request,
    maxBodyBytes: number,
    signal: AbortSignal,
  ): Promise<{ body: string; release: () => void }>;
} {
  let totalBytes = 0;
  return {
    async read(request, maxBodyBytes, signal) {
      let ownedBytes = 0;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        totalBytes -= ownedBytes;
      };
      try {
        if (!request.body) return { body: '', release };
        const reader = request.body.getReader();
        const chunks: Uint8Array[] = [];
        for (;;) {
          const { done, value } = await awaitWithSignal(reader.read(), signal, () => {
            void reader.cancel().catch(() => {});
            return createRequestCanceledError(undefined, signal.reason);
          });
          if (done) break;
          if (ownedBytes + value.byteLength > maxBodyBytes) {
            void reader.cancel().catch(() => {});
            throw new AppError('INVALID_ARGS', 'Proxy request body is too large.');
          }
          if (totalBytes + value.byteLength > MAX_IN_FLIGHT_RPC_BODY_BYTES) {
            void reader.cancel().catch(() => {});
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
