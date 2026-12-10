import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

const PROVIDER_RESPONSE_REASONS = {
  // A provider response body is larger than the byte budget its caller allows.
  tooLarge: { reason: 'provider_response_too_large' },
  // A provider answered a credentialed request with a redirect, which the sender never follows.
  redirectRefused: { reason: 'provider_redirect_refused' },
} as const satisfies ReasonTable<'provider response'>;

const PROVIDER_TEXT_BODY_LIMIT_BYTES = 1024 * 1024;
export const PROVIDER_LARGE_BODY_LIMIT_BYTES = 32 * 1024 * 1024;
export const PROVIDER_METADATA_BODY_LIMIT_BYTES = 256 * 1024;

/** Reads a response body and cancels the stream once it passes `maxBytes`. */
export async function readBoundedResponse(
  response: Response,
  maxBytes: number = PROVIDER_TEXT_BODY_LIMIT_BYTES,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        throw new AppError('COMMAND_FAILED', 'Provider response exceeds the size limit.', {
          reason: PROVIDER_RESPONSE_REASONS.tooLarge.reason,
          limitBytes: maxBytes,
          status: response.status,
        });
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes?: number,
): Promise<string> {
  return new TextDecoder().decode(await readBoundedResponse(response, maxBytes));
}

/** A credentialed request sets `redirect: 'manual'`; any 3xx answer is refused instead of followed. */
export async function refuseRedirect(response: Response): Promise<void> {
  if (response.status < 300 || response.status > 399) return;
  await response.body?.cancel().catch(() => {});
  throw new AppError(
    'COMMAND_FAILED',
    'Provider answered a credentialed request with a redirect.',
    {
      reason: PROVIDER_RESPONSE_REASONS.redirectRefused.reason,
      status: response.status,
    },
  );
}
