import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

const MAX_LIMRUN_CONTROL_RESPONSE_BYTES = 32 * 1024 * 1024;
const LIMRUN_CONTROL_RESPONSE_REASONS = {
  tooLarge: { reason: 'provider_response_too_large' },
} as const satisfies ReasonTable<'limrun'>;

export async function readLimrunControlText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes).toString('utf8');
      bytes += value.byteLength;
      if (bytes > MAX_LIMRUN_CONTROL_RESPONSE_BYTES) {
        throw new AppError('COMMAND_FAILED', 'Limrun response exceeds the size limit.', {
          reason: LIMRUN_CONTROL_RESPONSE_REASONS.tooLarge.reason,
          limitBytes: MAX_LIMRUN_CONTROL_RESPONSE_BYTES,
        });
      }
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export async function readLimrunControlJson<T>(response: Response): Promise<T> {
  return JSON.parse(await readLimrunControlText(response)) as T;
}
