import type { SessionStore } from '../core/session-store.ts';
import type { LeaseRegistry } from '../resources/lease-registry.ts';
import type { TenantSessionNamespace } from '../core/session-tenant-scope.ts';
import { admitUploadAuthority, type UploadAuthority } from './upload-authority.ts';
import { reserveUploadCapacity } from './upload-capacity.ts';
import http from 'node:http';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import type { DaemonRequest } from '../core/daemon-request.ts';
import {
  trackUploadedArtifact,
  removeStagedUpload,
  type ArtifactOwner,
} from '../resources/artifact-tracking.ts';
import {
  type BeginResumableUploadOptions,
  beginResumableUpload,
  finalizeResumableUpload,
  receiveResumableUploadChunk,
} from './resumable-upload.ts';
import { receiveUpload } from './upload.ts';
import { sendRestJsonError } from './http-errors.ts';
import { beginUploadTransferIngress, type UploadTransferIngress } from './upload-ingress.ts';
import { readNodeHttpRequestBody } from '@agent-device/host-kit/transport';

const DIRECT_UPLOAD_PATH_PREFIX = '/upload/direct/';

type UploadHttpRoute =
  | { kind: 'upload' }
  | { kind: 'preflight' }
  | { kind: 'direct'; uploadId: string }
  | { kind: 'finalize' };

type UploadPreflightBody = Pick<
  BeginResumableUploadOptions,
  | 'artifactType'
  | 'contentType'
  | 'fileName'
  | 'platform'
  | 'sha256'
  | 'sizeBytes'
  | 'uploadAttemptId'
>;

type UploadFinalizeBody = {
  uploadId: string;
};

type AuxiliaryHttpAuthorizer = (params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  daemonRequest: Pick<DaemonRequest, 'command' | 'positionals'>;
  /** The upload ingress signal: authorization stops at the same deadline or disconnect. */
  signal: AbortSignal;
  /** The upload ingress commit gate: a refusal after the hook answers through it. */
  commit: <T>(work: () => T) => T;
}) => Promise<{ tenantId?: string; sessionNamespace?: TenantSessionNamespace } | null>;
type AdmittedUploadAuthorizer = (
  request: Parameters<AuxiliaryHttpAuthorizer>[0],
) => Promise<UploadAuthority | null>;

export function tryHandleUploadHttpRoute(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  authorize: AuxiliaryHttpAuthorizer;
  token: string;
  origin: string;
  leaseRegistry?: LeaseRegistry;
  sessionStore?: SessionStore;
}): boolean {
  const { req, res, authorize, token, origin } = params;
  const route = resolveUploadHttpRoute(req);
  if (route === null) return false;

  const admit: AdmittedUploadAuthorizer = async (request) => {
    const auth = await authorize(request);
    return auth ? admitUploadAuthority({ ...params, req, auth, signal: request.signal }) : null;
  };
  void handleUploadHttpRoute(route, req, res, admit, token, origin);
  return true;
}

async function handleUploadHttpRoute(
  route: UploadHttpRoute,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AdmittedUploadAuthorizer,
  token: string,
  origin: string,
): Promise<void> {
  switch (route.kind) {
    case 'preflight':
      await handleUploadPreflight(req, res, authorize, token, origin);
      return;
    case 'direct':
      await handleResumableUpload(route.uploadId, req, res, authorize);
      return;
    case 'finalize':
      await handleUploadFinalize(req, res, authorize);
      return;
    case 'upload':
      await handleUpload(req, res, authorize);
      return;
  }
}

function resolveUploadHttpRoute(req: http.IncomingMessage): UploadHttpRoute | null {
  const pathname = req.url?.split('?')[0];
  if (req.method === 'POST' && pathname === '/upload/preflight') return { kind: 'preflight' };
  if (req.method === 'PUT' && req.url?.startsWith(DIRECT_UPLOAD_PATH_PREFIX)) {
    return {
      kind: 'direct',
      uploadId: req.url.slice(DIRECT_UPLOAD_PATH_PREFIX.length).replace(/\?.*$/, ''),
    };
  }
  if (req.method === 'POST' && pathname === '/upload/finalize') return { kind: 'finalize' };
  if (req.method === 'POST' && pathname === '/upload') return { kind: 'upload' };
  return null;
}

/**
 * Runs one upload route under its ingress owner (#4441): finite budgets admitted at the
 * callback (a 600-second aggregate plus a 120-second body-inactivity ceiling), the
 * authorization under the same signal, one failure answer, and one release.
 */
async function runUploadRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AdmittedUploadAuthorizer,
  positionals: string[],
  handle: (auth: UploadAuthority, ingress: UploadTransferIngress) => Promise<void>,
): Promise<void> {
  const ingress = beginUploadTransferIngress({ req, res });
  let auth: UploadAuthority | null = null;
  try {
    auth = await authorizeUpload(authorize, req, res, ingress, positionals);
    if (!auth) return;
    const admitted = auth;
    await handle(admitted, {
      ...ingress,
      commit: (work) =>
        ingress.commit(() => {
          admitted.assertCurrent();
          return work();
        }),
    });
  } catch (error) {
    answerUploadFailure(res, error, ingress.commit);
  } finally {
    auth?.release();
    ingress.dispose();
  }
}

/** The upload command and positionals the auth hook sees, under the ingress signal. */
async function authorizeUpload(
  authorize: AdmittedUploadAuthorizer,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ingress: { signal: AbortSignal; commit: <T>(work: () => T) => T },
  positionals: string[],
): Promise<UploadAuthority | null> {
  return await authorize({
    req,
    res,
    signal: ingress.signal,
    commit: ingress.commit,
    daemonRequest: { command: 'upload', positionals },
  });
}

async function handleUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AdmittedUploadAuthorizer,
): Promise<void> {
  await runUploadRoute(req, res, authorize, [], async (auth, ingress) => {
    sendUploadedArtifactResponse(
      res,
      await receiveUpload(req, {
        reserveCapacity: (bytes) => reserveUploadCapacity(auth.owner.tenantId, bytes),
        signal: ingress.signal,
        onBodyBytes: (bytes) => ingress.onAcceptedBodyBytes(bytes),
        onBodyComplete: () => ingress.bodyComplete(),
      }),
      auth.owner,
      ingress.commit,
    );
  });
}

async function handleUploadPreflight(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AdmittedUploadAuthorizer,
  token: string,
  origin: string,
): Promise<void> {
  await runUploadRoute(req, res, authorize, ['preflight'], async (auth, ingress) => {
    const body = await readRestJsonBody(req, 64 * 1024, ingress.onAcceptedBodyBytes);
    // The JSON body is fully received: inactivity stops here and the remaining work
    // observes only the aggregate (#4441).
    ingress.bodyComplete();
    const preflight = readUploadPreflightBody(body);
    // bodyComplete above committed under the recorded deadlines in this same turn, so no
    // ticket is created after a deadline. A ticket created here is published only when
    // its answer commits; a refused commit removes it again.
    beginResumableUpload(
      {
        baseUrl: origin,
        tokenHeaders: buildUploadTicketAuthHeaders(token),
        ...preflight,
        owner: auth.owner,
      },
      (upload) => ingress.commit(() => sendJson(res, { ok: true, ...upload })),
    );
  });
}

async function handleResumableUpload(
  uploadId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AdmittedUploadAuthorizer,
): Promise<void> {
  await runUploadRoute(req, res, authorize, ['direct', uploadId], async (auth, ingress) => {
    const result = await receiveResumableUploadChunk({
      uploadId,
      req,
      owner: auth.owner,
      signal: ingress.signal,
      commit: ingress.commit,
      onAcceptedBytes: (bytes) => ingress.onAcceptedBodyBytes(bytes),
      onBodyComplete: () => ingress.bodyComplete(),
    });
    ingress.commit(() => {
      if (result.complete) {
        res.statusCode = 200;
        res.end('ok');
        return;
      }
      res.statusCode = 308;
      if (result.offset > 0) {
        res.setHeader('range', `bytes=0-${result.offset - 1}`);
      }
      res.setHeader('x-upload-offset', String(result.offset));
      res.end();
    });
  });
}

async function handleUploadFinalize(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AdmittedUploadAuthorizer,
): Promise<void> {
  await runUploadRoute(req, res, authorize, ['finalize'], async (auth, ingress) => {
    const body = await readRestJsonBody(req, 64 * 1024, ingress.onAcceptedBodyBytes);
    // The JSON body is fully received: inactivity stops here, so the post-body hash,
    // extraction and registration observe only the aggregate (#4441).
    ingress.bodyComplete();
    const finalize = readUploadFinalizeBody(body);
    sendUploadedArtifactResponse(
      res,
      // The request's ingress signal is threaded through the serialized admission into
      // the post-body hash, the owned extraction stream and artifact materialization.
      await finalizeResumableUpload(finalize.uploadId, auth.owner, {
        signal: ingress.signal,
        commit: ingress.commit,
      }),
      auth.owner,
      ingress.commit,
    );
  });
}

function sendJson(res: http.ServerResponse, body: Record<string, unknown>): void {
  res.statusCode = 200;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

/**
 * Registers a finished artifact and answers, as one commit. A refused commit (a deadline
 * that passed first) removes the unregistered directory and answers with the same typed
 * expiry as the timer.
 */
function sendUploadedArtifactResponse(
  res: http.ServerResponse,
  result: { artifactPath: string; tempDir: string; releaseReservation?: () => void },
  owner: ArtifactOwner,
  commit: <T>(work: () => T) => T,
): void {
  let registered = false;
  try {
    commit(() => {
      const uploadId = trackUploadedArtifact({
        artifactPath: result.artifactPath,
        tempDir: result.tempDir,
        owner,
        releaseReservation: result.releaseReservation,
      });
      registered = true;
      sendJson(res, { ok: true, uploadId });
    });
  } catch (error) {
    if (!registered) removeStagedUpload(result.tempDir, result.releaseReservation);
    throw error;
  }
}

/**
 * Answers a route failure through the same deadline check as a success: a deadline that
 * passed first answers with its own expiry instead, and an exchange the ingress already
 * ended gets no second answer.
 */
function answerUploadFailure(
  res: http.ServerResponse,
  error: unknown,
  commit: <T>(work: () => T) => T,
): void {
  if (res.headersSent) return;
  try {
    commit(() => sendRestJsonError(res, normalizeError(error)));
  } catch {
    // The ingress answered with its expiry, or the client is gone.
  }
}

async function readRestJsonBody(
  req: http.IncomingMessage,
  maxBodyBytes: number,
  onAcceptedBytes: (bytes: number) => void,
): Promise<Record<string, unknown>> {
  const raw = (
    await readNodeHttpRequestBody(req, maxBodyBytes, 'Request body is too large.', onAcceptedBytes)
  ).toString('utf8');
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected object');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new AppError('INVALID_ARGS', 'Invalid JSON request body', {}, error);
  }
}

function readUploadPreflightBody(record: Record<string, unknown>): UploadPreflightBody {
  return {
    sha256: readRequiredText(record, 'sha256'),
    uploadAttemptId: readRequiredText(record, 'uploadAttemptId'),
    fileName: readRequiredText(record, 'fileName'),
    sizeBytes: readRequiredInteger(record, 'sizeBytes'),
    artifactType: readRequiredArtifactType(record),
    platform: readOptionalText(record, 'platform'),
    contentType: readOptionalText(record, 'contentType'),
  };
}

function readUploadFinalizeBody(record: Record<string, unknown>): UploadFinalizeBody {
  return {
    uploadId: readRequiredText(record, 'uploadId'),
  };
}

function readRequiredText(record: Record<string, unknown>, key: string): string {
  const value = readOptionalText(record, key)?.trim();
  if (!value) throw new AppError('INVALID_ARGS', `${key} is required`);
  return value;
}

function readOptionalText(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function readRequiredInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new AppError('INVALID_ARGS', `${key} must be an integer`);
  }
  return value;
}

function readRequiredArtifactType(record: Record<string, unknown>): 'file' | 'app-bundle' {
  const value = readRequiredText(record, 'artifactType');
  if (value === 'file' || value === 'app-bundle') return value;
  throw new AppError('INVALID_ARGS', 'artifactType must be "file" or "app-bundle"');
}

function buildUploadTicketAuthHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'x-agent-device-token': token,
  };
}
