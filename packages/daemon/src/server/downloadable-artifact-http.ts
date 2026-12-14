import http from 'node:http';
import { once } from 'node:events';
import { Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { AppError, normalizeError, type ReasonTable } from '@agent-device/kernel/errors';
import { DAEMON_HTTP_LEASE_HEADER } from '@agent-device/contracts/daemon-http';
import type { DaemonRequest } from '../core/daemon-request.ts';
import {
  cleanupDownloadableArtifact,
  listDownloadableArtifacts,
  listExpiredArtifacts,
  openDownloadableArtifact,
  type DownloadableArtifactReader,
} from '../resources/artifact-tracking.ts';
import { failStreamedHttpResponse, sendRestJsonError } from './http-errors.ts';
import { decodeUriSegment } from './http-request-target.ts';
import { responseDisconnectSignal } from './http/response-disconnect-signal.ts';

const ARTIFACT_DOWNLOAD_REASONS = {
  // The artifact stream ended at a different size than the daemon recorded; `details` gives both
  // sizes.
  sizeMismatch: { reason: 'artifact_size_mismatch' },
} as const satisfies ReasonTable<'artifact downloads'>;

type DownloadableArtifactHttpRoute =
  | { kind: 'inventory' }
  | { kind: 'download'; artifactId: string };

type DownloadableArtifactHttpAuthorizer = (params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  daemonRequest: Pick<DaemonRequest, 'command' | 'positionals'>;
}) => Promise<{ tenantId?: string } | null>;

export function tryHandleDownloadableArtifactHttpRoute(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  authorize: DownloadableArtifactHttpAuthorizer;
  retainArtifacts?: boolean;
  /** The runtime host's environment, handed to the directory-archive spawn. */
  hostEnv: NodeJS.ProcessEnv;
}): boolean {
  const { req, res, authorize, retainArtifacts, hostEnv } = params;
  const route = resolveDownloadableArtifactHttpRoute(req);
  if (route === null) return false;

  void handleDownloadableArtifactHttpRoute(route, req, res, authorize, {
    retainArtifacts,
    hostEnv,
  });
  return true;
}

async function handleDownloadableArtifactHttpRoute(
  route: DownloadableArtifactHttpRoute,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: DownloadableArtifactHttpAuthorizer,
  options: { retainArtifacts?: boolean; hostEnv: NodeJS.ProcessEnv },
): Promise<void> {
  switch (route.kind) {
    case 'inventory':
      await handleArtifactInventory(req, res, authorize, options);
      return;
    case 'download':
      await handleArtifactDownload(route.artifactId, req, res, authorize, options);
      return;
  }
}

function resolveDownloadableArtifactHttpRoute(
  req: http.IncomingMessage,
): DownloadableArtifactHttpRoute | null {
  if (req.method !== 'GET') return null;
  const pathname = readRequestPathname(req.url);
  if (pathname === '/artifacts' || pathname === '/artifacts/') {
    return { kind: 'inventory' };
  }
  if (!pathname.startsWith('/artifacts/')) return null;
  return { kind: 'download', artifactId: readArtifactId(pathname) };
}

async function handleArtifactDownload(
  artifactId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: DownloadableArtifactHttpAuthorizer,
  options: { retainArtifacts?: boolean; hostEnv: NodeJS.ProcessEnv },
): Promise<void> {
  if (!artifactId) {
    res.statusCode = 400;
    res.end('Missing artifact id');
    return;
  }

  const signal = responseDisconnectSignal(req, res);
  try {
    const auth = await authorize({
      req,
      res,
      daemonRequest: {
        command: 'download_artifact',
        positionals: [artifactId],
      },
    });
    if (!auth) return;

    const artifact = await openDownloadableArtifact(
      artifactId,
      artifactReader(req, auth),
      options.hostEnv,
      signal,
    );
    const { stream } = artifact;
    const consumeWhenRead = !artifact.singleUse && options.retainArtifacts !== true;
    const closed = finished(stream, { cleanup: true }).catch(() => {});
    try {
      artifact.signal.throwIfAborted();
      if (stream.errored) throw stream.errored;
      if (stream.pending) await once(stream, 'ready', { signal: artifact.signal });
      res.statusCode = 200;
      res.setHeader('content-type', artifact.mimeType);
      res.setHeader('content-length', String(artifact.sizeBytes));
      if (artifact.fileName) {
        res.setHeader('content-disposition', attachmentDisposition(artifact.fileName));
      }
      let bytesRead = 0;
      let singleUseEnd: Buffer | undefined;
      const checked = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytesRead += chunk.length;
          if (bytesRead >= artifact.sizeBytes) {
            if (artifact.singleUse) {
              // Sent with the end of the response, so a client that has it all finds the id ended.
              singleUseEnd = chunk;
              callback();
              return;
            }
            if (consumeWhenRead) cleanupDownloadableArtifact(artifactId);
          }
          callback(null, chunk);
        },
        flush(callback) {
          if (bytesRead !== artifact.sizeBytes) {
            callback(
              new AppError('COMMAND_FAILED', 'Artifact read did not match its declared size', {
                reason: ARTIFACT_DOWNLOAD_REASONS.sizeMismatch.reason,
                expectedBytes: artifact.sizeBytes,
                actualBytes: bytesRead,
              }),
            );
            return;
          }
          if (consumeWhenRead) cleanupDownloadableArtifact(artifactId);
          callback(null, singleUseEnd);
        },
      });
      await pipeline(stream, checked, res, { signal: artifact.signal });
      if (artifact.singleUse) cleanupDownloadableArtifact(artifactId);
    } finally {
      stream.destroy();
      await closed;
      artifact.release();
    }
  } catch (error) {
    failStreamedHttpResponse(res, error);
  }
}

// `setHeader` throws on control characters and code points above U+00FF, so a name outside
// printable ASCII goes in `filename*` (RFC 6266), with an ASCII `filename` fallback.
function attachmentDisposition(fileName: string): string {
  const quotable = fileName.replace(/"/g, '');
  const fallback = quotable.replace(/[^ -~]/gu, '_');
  const disposition = `attachment; filename="${fallback}"`;
  if (fallback === quotable) return disposition;
  // The UTF-8 round trip replaces lone surrogates, which `encodeURIComponent` rejects.
  const encoded = encodeURIComponent(Buffer.from(quotable).toString()).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename*=UTF-8''${encoded}`;
}

async function handleArtifactInventory(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: DownloadableArtifactHttpAuthorizer,
  options: { hostEnv: NodeJS.ProcessEnv },
): Promise<void> {
  try {
    const auth = await authorize({
      req,
      res,
      daemonRequest: {
        command: 'list_artifacts',
        positionals: [],
      },
    });
    if (!auth) return;

    const reader = artifactReader(req, auth);
    const artifacts = await listDownloadableArtifacts(reader, options.hostEnv);
    const expired = listExpiredArtifacts(reader);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ artifacts, ...(expired.length > 0 ? { expired } : {}) }));
  } catch (error) {
    sendRestJsonError(res, normalizeError(error));
  }
}

function artifactReader(
  req: http.IncomingMessage,
  auth: { tenantId?: string },
): DownloadableArtifactReader {
  const leaseId = req.headers[DAEMON_HTTP_LEASE_HEADER];
  return { tenantId: auth.tenantId, ...(typeof leaseId === 'string' ? { leaseId } : {}) };
}

function readArtifactId(pathname: string): string {
  const encoded = pathname.slice('/artifacts/'.length);
  if (!encoded || encoded.includes('/')) return '';
  return decodeUriSegment(encoded);
}

function readRequestPathname(requestUrl: string | undefined): string {
  const requestTarget = requestUrl || '/';
  const queryIndex = requestTarget.indexOf('?');
  return queryIndex >= 0 ? requestTarget.slice(0, queryIndex) || '/' : requestTarget;
}
