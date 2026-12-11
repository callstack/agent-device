import fs from 'node:fs';
import https from 'node:https';
import { pipeline, Transform } from 'node:stream';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { approveDownloadSourceUrl } from '@agent-device/provision-kit/install-source-network';

const REVYL_UPLOAD_REASONS = {
  // The storage URL Revyl returned is not an HTTPS URL on a public address.
  destinationRefused: { reason: 'revyl_upload_destination_refused' },
  // Revyl storage answered the upload with a non-2xx status, including a redirect, which is never followed.
  rejected: { reason: 'revyl_upload_rejected' },
  // Revyl storage never answered the upload, or the build stream failed or did not hold exactly its stat'ed size.
  unreachable: { reason: 'revyl_upload_unreachable' },
} as const satisfies ReasonTable<'revyl provider'>;

/**
 * Streams the build to the storage URL Revyl returned. The URL must be HTTPS on a public address; the
 * upload follows no redirect and carries no Revyl credentials.
 */
export async function uploadRevylArtifact(
  uploadUrl: string,
  file: Readonly<{ filePath: string; size: number }>,
  contentType: string,
  signal?: AbortSignal,
): Promise<void> {
  const url = URL.parse(uploadUrl);
  let approved: Awaited<ReturnType<typeof approveDownloadSourceUrl>>;
  try {
    if (url?.protocol !== 'https:') throw new Error('Upload URL is not HTTPS.');
    approved = await approveDownloadSourceUrl(url, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new AppError(
      'COMMAND_FAILED',
      'Revyl returned an upload destination that is not a public HTTPS address.',
      { reason: REVYL_UPLOAD_REASONS.destinationRefused.reason },
      error,
    );
  }
  const { address, family } = approved;
  let status: number;
  try {
    if (file.size <= 0) throw new Error('The build file is empty.');
    status = await new Promise<number>((resolve, reject) => {
      const request = https.request(
        url,
        {
          method: 'PUT',
          // A fresh socket per upload: a pooled or env-proxy agent would skip the pinned lookup.
          agent: false,
          headers: { 'Content-Type': contentType, 'Content-Length': String(file.size) },
          // The socket dials the approved address; the URL host still names SNI, the certificate and Host.
          lookup: (_host, options, callback) =>
            options.all ? callback(null, [{ address, family }]) : callback(null, address, family),
          ...(signal === undefined ? {} : { signal }),
        },
        (response) => {
          response.resume();
          response.on('error', fail);
          answered = response.statusCode ?? 0;
          settle();
        },
      );
      let answered: number | undefined;
      let streamed = false;
      // The upload succeeds only after both the answer and the full body stream are in.
      const settle = () => {
        if (answered !== undefined && streamed) resolve(answered);
      };
      // A refusal that arrives before the connection drops still names its status; an incomplete 2xx body is no success.
      const fail = (error: Error) => {
        if (answered !== undefined && (answered < 200 || answered >= 300)) resolve(answered);
        else reject(error);
      };
      request.on('error', fail);
      // The body is exactly the stat'ed size: bytes past it are never read, and an early end fails the upload.
      let sent = 0;
      const exactSize = new Transform({
        transform: (chunk: Buffer, _encoding, done) => {
          sent += chunk.length;
          done(null, chunk);
        },
        flush: (done) =>
          done(
            sent === file.size
              ? null
              : new Error(`The build ended after ${sent} of ${file.size} bytes.`),
          ),
      });
      const source = fs.createReadStream(file.filePath, { start: 0, end: file.size - 1 });
      pipeline(source, exactSize, request, (error) => {
        if (error) {
          fail(error);
          return;
        }
        streamed = true;
        settle();
      });
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw new AppError(
      'COMMAND_FAILED',
      'Revyl storage did not accept the app upload.',
      { reason: REVYL_UPLOAD_REASONS.unreachable.reason },
      error,
    );
  }
  if (status < 200 || status >= 300) {
    throw new AppError(
      'COMMAND_FAILED',
      `Revyl storage refused the app upload with HTTP ${status}.`,
      { reason: REVYL_UPLOAD_REASONS.rejected.reason, status },
    );
  }
}
