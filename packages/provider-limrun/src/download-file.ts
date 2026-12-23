import fs from 'node:fs';
import path from 'node:path';
import { Readable, type Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import type { LimrunFileDownload } from './runtime-dependencies.ts';

/** Every `details.reason` a Limrun file download publishes. */
const LIMRUN_DOWNLOAD_REASONS = {
  // The instance answered the download with no body at all, so nothing could reach disk.
  emptyBody: { reason: 'limrun_download_empty_body' },
  // The instance refused the download; its HTTP status answers for the refusal.
  httpError: { reason: 'limrun_download_http_error' },
  // The transfer's own deadline passed before the file reached disk.
  timeout: { reason: 'limrun_download_timeout' },
  // The request or transfer failed, including when an authenticated endpoint redirects.
  failed: { reason: 'limrun_download_failed' },
  // The download body is larger than the byte budget, so the transfer stopped.
  tooLarge: { reason: 'limrun_download_too_large' },
  // An authenticated download requires HTTPS on the instance origin.
  endpointBlocked: { reason: 'limrun_download_endpoint_blocked' },
} as const satisfies ReasonTable<'limrun'>;

/**
 * Streams a public or instance-authenticated download to disk. Instance downloads require HTTPS
 * on the instance origin and refuse redirects. The transfer is bounded by `timeoutMs`. A failed
 * or timed-out attempt leaves no file at the destination.
 *
 * The destination is chosen by the caller. Download URLs and transport messages stay private.
 */
export async function downloadLimrunFile(options: LimrunFileDownload): Promise<void> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    const { instance } = options;
    const url = instance ? instanceDownloadUrl(instance.apiUrl, options.url) : options.url;
    await fs.promises.mkdir(path.dirname(options.destinationPath), { recursive: true });
    const body = await openFetchDownload(url, instance?.token, signal);
    const { createByteLimitStream, MAX_ARTIFACT_COMPRESSED_BYTES } =
      await import('@agent-device/host-kit/archive');
    const maxBytes = Math.min(
      options.maxBytes ?? MAX_ARTIFACT_COMPRESSED_BYTES,
      MAX_ARTIFACT_COMPRESSED_BYTES,
    );
    await writeDownloadBody(
      body,
      options.destinationPath,
      signal,
      createByteLimitStream({
        maxBytes,
        createLimitError: () =>
          new AppError('COMMAND_FAILED', 'Limrun download exceeds the size limit', {
            reason: LIMRUN_DOWNLOAD_REASONS.tooLarge.reason,
            limitBytes: maxBytes,
          }),
      }),
    );
  } catch (error) {
    await fs.promises.rm(options.destinationPath, { force: true }).catch(() => {});
    throw downloadFailure(error, options, timeout, signal);
  }
}

async function openFetchDownload(
  url: string | URL,
  token: string | undefined,
  signal: AbortSignal,
): Promise<WebReadableStream<Uint8Array> | null> {
  const authenticated = token !== undefined;
  const response = await fetch(url, {
    method: 'GET',
    headers: authenticated ? { Authorization: `Bearer ${token}` } : undefined,
    redirect: authenticated ? ('error' as const) : ('follow' as const),
    signal,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw httpFailure(response.status);
  }
  return response.body as WebReadableStream<Uint8Array> | null;
}

async function writeDownloadBody(
  body: WebReadableStream<Uint8Array> | null,
  destinationPath: string,
  signal: AbortSignal,
  limit: Transform,
): Promise<void> {
  if (!body) {
    throw new AppError('COMMAND_FAILED', 'Limrun download returned no body', {
      reason: LIMRUN_DOWNLOAD_REASONS.emptyBody.reason,
      destination: path.basename(destinationPath),
    });
  }
  await pipeline(Readable.fromWeb(body), limit, fs.createWriteStream(destinationPath), { signal });
}

function instanceDownloadUrl(apiUrl: string, value: string): URL {
  const url = URL.parse(value);
  const instance = URL.parse(apiUrl);
  if (
    !url ||
    !instance ||
    url.origin !== instance.origin ||
    url.username ||
    url.password ||
    url.protocol !== 'https:'
  ) {
    throw new AppError('COMMAND_FAILED', 'Limrun refused the authenticated download endpoint.', {
      reason: LIMRUN_DOWNLOAD_REASONS.endpointBlocked.reason,
      hint: 'Use an HTTPS instance URL and download from that same origin.',
    });
  }
  return url;
}

/**
 * Refuses a download by its HTTP status. The peer's body is deliberately unread: it is the peer's own
 * text and this request is authenticated with a token the peer can echo, so a published preview could
 * carry that token out with or without its label. `statusCode` is what a caller acts on — a missing
 * recording and a missing file are both a 404 answer, not a failure of the transfer.
 */
function httpFailure(statusCode: number): AppError {
  return new AppError('COMMAND_FAILED', `Limrun download failed with HTTP ${statusCode}`, {
    statusCode,
    reason: LIMRUN_DOWNLOAD_REASONS.httpError.reason,
  });
}

/**
 * Names why a download did not reach disk. A fetch failure's own text is not published: it can quote
 * the request URL, and this request's URL can be the caller's instance token. The failure is answered
 * by its typed reason and by the transport class: a rejected URL, a refused connection, or an
 * interrupted transfer.
 */
function downloadFailure(
  error: unknown,
  options: LimrunFileDownload,
  timeout: AbortSignal,
  signal: AbortSignal,
): unknown {
  if (error instanceof AppError) return error;
  const authenticated = options.instance !== undefined;
  if (options.signal?.aborted && signal.reason === options.signal.reason) {
    const reason: unknown = options.signal.reason;
    if (reason instanceof AppError) return reason;
    if (!(reason instanceof Error && reason.name === 'TimeoutError')) {
      return createRequestCanceledError(undefined, reason);
    }
    return new AppError('COMMAND_FAILED', 'Limrun download deadline expired', {
      reason: LIMRUN_DOWNLOAD_REASONS.timeout.reason,
      timeoutMs: options.timeoutMs,
      transport: transportSummary(error, authenticated),
    });
  }
  if (timeout.aborted) {
    return new AppError('COMMAND_FAILED', 'Limrun download timed out', {
      reason: LIMRUN_DOWNLOAD_REASONS.timeout.reason,
      timeoutMs: options.timeoutMs,
    });
  }
  return new AppError('COMMAND_FAILED', 'Limrun download failed', {
    reason: LIMRUN_DOWNLOAD_REASONS.failed.reason,
    transport: transportSummary(error, authenticated),
  });
}

/**
 * Fetch uses `TypeError` for redirect refusals as well as invalid requests. Keep the public
 * download label and use a broader label for authenticated fetch failures.
 */
function transportSummary(error: unknown, authenticated: boolean): string {
  if (error instanceof TypeError) return authenticated ? 'request-failed' : 'invalid-request';
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : 'unknown';
}
