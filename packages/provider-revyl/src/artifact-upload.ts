import fs from 'node:fs';
import { Readable } from 'node:stream';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { approveDownloadSourceUrl } from '@agent-device/provision-kit/install-source-network';

const REVYL_UPLOAD_REASONS = {
  // The storage URL Revyl returned is not an HTTPS URL on a public address.
  destinationRefused: { reason: 'revyl_upload_destination_refused' },
  // Revyl storage answered the upload with a non-2xx status.
  rejected: { reason: 'revyl_upload_rejected' },
  // Revyl storage never answered the upload, or answered with a redirect.
  unreachable: { reason: 'revyl_upload_unreachable' },
} as const satisfies ReasonTable<'revyl provider'>;

/**
 * Streams the build to the storage URL Revyl returned. The URL must be HTTPS on a public address; the
 * upload follows no redirect and carries no Revyl credentials.
 */
export async function uploadRevylArtifact(
  fetchImpl: typeof fetch,
  uploadUrl: string,
  file: Readonly<{ filePath: string; size: number }>,
  contentType: string,
  signal?: AbortSignal,
): Promise<void> {
  const url = URL.parse(uploadUrl);
  try {
    if (url?.protocol !== 'https:') throw new Error('Upload URL is not HTTPS.');
    await approveDownloadSourceUrl(url, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new AppError(
      'COMMAND_FAILED',
      'Revyl returned an upload destination that is not a public HTTPS address.',
      { reason: REVYL_UPLOAD_REASONS.destinationRefused.reason },
      error,
    );
  }
  // Node streams a request body only in half-duplex mode, which the DOM `RequestInit` type omits.
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT',
    headers: { 'Content-Type': contentType, 'Content-Length': String(file.size) },
    body: Readable.toWeb(fs.createReadStream(file.filePath)) as ReadableStream<Uint8Array>,
    duplex: 'half',
    redirect: 'error',
    ...(signal === undefined ? {} : { signal }),
  };
  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    signal?.throwIfAborted();
    throw new AppError(
      'COMMAND_FAILED',
      'Revyl storage did not accept the app upload.',
      { reason: REVYL_UPLOAD_REASONS.unreachable.reason },
      error,
    );
  }
  if (!response.ok) {
    throw new AppError(
      'COMMAND_FAILED',
      `Revyl storage refused the app upload with HTTP ${response.status}.`,
      { reason: REVYL_UPLOAD_REASONS.rejected.reason, status: response.status },
    );
  }
}
