import { AppError } from '@agent-device/kernel/errors';
import { PROVIDER_RESPONSE_REASONS } from '@agent-device/contracts/remote';

const MAX_LIMRUN_CONTROL_RESPONSE_BYTES = 32 * 1024 * 1024;

export async function readLimrunControlText(
  response: Response,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const declaredBytes = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredBytes) && declaredBytes > MAX_LIMRUN_CONTROL_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw responseTooLarge();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel(signal?.reason).catch(() => {});
  signal?.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return new TextDecoder().decode(Buffer.concat(chunks, bytes));
      bytes += value.byteLength;
      if (bytes > MAX_LIMRUN_CONTROL_RESPONSE_BYTES) {
        throw responseTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    void reader.cancel().catch(() => {});
  }
}

function responseTooLarge(): AppError {
  return new AppError('COMMAND_FAILED', 'Limrun response exceeds the size limit.', {
    reason: PROVIDER_RESPONSE_REASONS.tooLarge.reason,
    limitBytes: MAX_LIMRUN_CONTROL_RESPONSE_BYTES,
  });
}

export async function readLimrunControlJson<T>(response: Response): Promise<T> {
  return JSON.parse(await readLimrunControlText(response)) as T;
}
