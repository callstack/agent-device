import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { LimrunFileDownload } from '@agent-device/provider-limrun';
import { isLoopbackHostname } from '@agent-device/contracts/loopback-host';

const RESPONSE_BODY_PREVIEW_BYTES = 500;
const MAX_LIMRUN_DOWNLOAD_BYTES = 512 * 1024 * 1024;

// Why a Limrun file download did not land. The destination is removed on every failure, so each row
// means "retry from the same URL", and `limrun_download_failed` adds that the transport itself broke.
const LIMRUN_DOWNLOAD_REASONS = {
  // The service answered the download with an error status; `details.statusCode` and `details.body` carry its reply.
  httpError: { reason: 'limrun_download_http_error' },
  // The download passed its deadline; `details.timeoutMs` is that deadline.
  timeout: { reason: 'limrun_download_timeout' },
  // The transfer broke for a reason the service never answered with, kept in `details.cause`.
  failed: { reason: 'limrun_download_failed' },
  // The provider supplied an invalid, insecure, or cross-origin download URL.
  unsafeUrl: { reason: 'limrun_download_unsafe_url' },
  // The downloaded response exceeds the file-size budget.
  tooLarge: { reason: 'limrun_download_too_large' },
} as const satisfies ReasonTable<'limrun'>;

/**
 * Streams one authenticated Limrun download to disk. The transfer is bounded by `timeoutMs`; a
 * failed or timed-out attempt leaves no file at the destination, so the caller can retry from the
 * same URL and never mistakes an earlier attempt's file for this one's.
 */
export async function downloadLimrunFile(options: LimrunFileDownload): Promise<void> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    const { url, carriesHeaders } = requireLimrunDownloadUrl(options);
    await fs.promises.mkdir(path.dirname(options.destinationPath), { recursive: true });
    const response = await fetch(url, {
      method: 'GET',
      headers: options.headers,
      redirect: carriesHeaders || options.expectedOrigin !== undefined ? 'error' : 'follow',
      signal,
    });
    if (!response.ok) throw await httpFailure(response, options);
    const declaredBytes = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_LIMRUN_DOWNLOAD_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new AppError('COMMAND_FAILED', 'Limrun download exceeds the size limit', {
        reason: LIMRUN_DOWNLOAD_REASONS.tooLarge.reason,
        limitBytes: MAX_LIMRUN_DOWNLOAD_BYTES,
      });
    }
    if (!response.body) {
      throw new AppError('COMMAND_FAILED', 'Limrun download returned no body', {
        url: options.url,
      });
    }
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.byteLength;
        if (bytes > MAX_LIMRUN_DOWNLOAD_BYTES) {
          callback(
            new AppError('COMMAND_FAILED', 'Limrun download exceeds the size limit', {
              reason: LIMRUN_DOWNLOAD_REASONS.tooLarge.reason,
              limitBytes: MAX_LIMRUN_DOWNLOAD_BYTES,
            }),
          );
          return;
        }
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
      limit,
      fs.createWriteStream(options.destinationPath),
      { signal },
    );
  } catch (error) {
    await fs.promises.rm(options.destinationPath, { force: true }).catch(() => {});
    throw downloadFailure(error, options, timeout, signal);
  }
}

function requireLimrunDownloadUrl(options: LimrunFileDownload): {
  url: URL;
  carriesHeaders: boolean;
} {
  const url = requireLimrunApiUrl(options.url);
  const carriesHeaders = Object.keys(options.headers).length > 0;
  if (
    (carriesHeaders && options.expectedOrigin === undefined) ||
    (options.expectedOrigin !== undefined && url.origin !== options.expectedOrigin)
  ) {
    throw new AppError('COMMAND_FAILED', 'Limrun download URL is not admitted', {
      reason: LIMRUN_DOWNLOAD_REASONS.unsafeUrl.reason,
      origin: url.origin,
    });
  }
  return { url, carriesHeaders };
}

/** Admit a Limrun API URL before any request sends a bearer or caller-supplied header. */
export function requireLimrunApiUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError('COMMAND_FAILED', 'Limrun API URL is invalid', {
      reason: LIMRUN_DOWNLOAD_REASONS.unsafeUrl.reason,
    });
  }
  if (
    url.username ||
    url.password ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHostname(url.hostname)))
  ) {
    throw new AppError('COMMAND_FAILED', 'Limrun API URL is not admitted', {
      reason: LIMRUN_DOWNLOAD_REASONS.unsafeUrl.reason,
      origin: url.origin,
    });
  }
  return url;
}

async function httpFailure(response: Response, options: LimrunFileDownload): Promise<AppError> {
  return new AppError('COMMAND_FAILED', `Limrun download failed with HTTP ${response.status}`, {
    url: options.url,
    statusCode: response.status,
    reason: LIMRUN_DOWNLOAD_REASONS.httpError.reason,
    body: await readBodyPreview(response),
  });
}

/** Reads at most the preview's bytes of an error body; a body that stalls fails like the transfer. */
async function readBodyPreview(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (bytes < RESPONSE_BODY_PREVIEW_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = RESPONSE_BODY_PREVIEW_BYTES - bytes;
      chunks.push(value.subarray(0, room));
      bytes += value.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

function downloadFailure(
  error: unknown,
  options: LimrunFileDownload,
  timeout: AbortSignal,
  signal: AbortSignal,
): unknown {
  if (error instanceof AppError) return error;
  if (options.signal?.aborted && signal.reason === options.signal.reason) {
    const reason: unknown = options.signal.reason;
    if (reason instanceof AppError) return reason;
    if (!(reason instanceof Error && reason.name === 'TimeoutError')) {
      return createRequestCanceledError(undefined, reason);
    }
    return new AppError(
      'COMMAND_FAILED',
      'Limrun download deadline expired',
      {
        url: options.url,
        reason: LIMRUN_DOWNLOAD_REASONS.timeout.reason,
        timeoutMs: options.timeoutMs,
      },
      reason,
    );
  }
  if (timeout.aborted) {
    return new AppError('COMMAND_FAILED', 'Limrun download timed out', {
      url: options.url,
      timeoutMs: options.timeoutMs,
      reason: LIMRUN_DOWNLOAD_REASONS.timeout.reason,
    });
  }
  return new AppError('COMMAND_FAILED', 'Limrun download failed', {
    url: options.url,
    reason: LIMRUN_DOWNLOAD_REASONS.failed.reason,
    cause: error instanceof Error ? error.message : String(error),
  });
}
