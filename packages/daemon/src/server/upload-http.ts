import { removeStagedUpload } from '../resources/staged-upload-cleanup.ts';
import http from 'node:http';
import { AppError, normalizeError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DaemonRequest } from '../core/daemon-request.ts';
import { trackUploadedArtifact } from '../resources/artifact-tracking.ts';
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
import { reserveUploadCapacity } from './upload-capacity.ts';
import {
  DAEMON_HTTP_LEASE_HEADER,
  DAEMON_HTTP_RUN_HEADER,
} from '@agent-device/contracts/daemon-http';
import type { LeaseRegistry } from '../resources/lease-registry.ts';
import { normalizeRequiredLeaseId } from '../resources/lease-registry-scope.ts';

const DIRECT_UPLOAD_PATH_PREFIX = '/upload/direct/';

const UPLOAD_LEASE_REASONS = {
  // A leased upload needs a tenant and lease registry.
  admissionRequired: { reason: 'UPLOAD_LEASE_ADMISSION_REQUIRED' },
} as const satisfies ReasonTable<'uploads'>;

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
}) => Promise<{ tenantId?: string } | null>;

export function tryHandleUploadHttpRoute(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  authorize: AuxiliaryHttpAuthorizer;
  token: string;
  origin: string;
  leaseRegistry?: LeaseRegistry;
}): boolean {
  const { req, res, authorize, token, origin, leaseRegistry } = params;
  const route = resolveUploadHttpRoute(req);
  if (route === null) return false;

  void handleUploadHttpRoute(route, req, res, authorize, token, origin, leaseRegistry);
  return true;
}

async function handleUploadHttpRoute(
  route: UploadHttpRoute,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AuxiliaryHttpAuthorizer,
  token: string,
  origin: string,
  leaseRegistry?: LeaseRegistry,
): Promise<void> {
  switch (route.kind) {
    case 'preflight':
      await handleUploadPreflight(req, res, authorize, token, origin, leaseRegistry);
      return;
    case 'direct':
      await handleResumableUpload(route.uploadId, req, res, authorize, leaseRegistry);
      return;
    case 'finalize':
      await handleUploadFinalize(req, res, authorize, leaseRegistry);
      return;
    case 'upload':
      await handleUpload(req, res, authorize, leaseRegistry);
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
  authorize: AuxiliaryHttpAuthorizer,
  leaseRegistry: LeaseRegistry | undefined,
  positionals: string[],
  handle: (
    auth: { tenantId?: string; leaseId?: string },
    ingress: UploadTransferIngress,
  ) => Promise<void>,
): Promise<void> {
  const ingress = beginUploadTransferIngress({ req, res });
  try {
    const auth = await authorizeUpload(authorize, req, res, ingress, positionals);
    if (!auth) return;
    await handle(
      { ...auth, leaseId: admitUploadLease(req, auth.tenantId, leaseRegistry) },
      ingress,
    );
  } catch (error) {
    answerUploadFailure(res, error, ingress.commit);
  } finally {
    ingress.dispose();
  }
}

function admitUploadLease(
  req: http.IncomingMessage,
  tenantId: string | undefined,
  leaseRegistry: LeaseRegistry | undefined,
): string | undefined {
  const header = req.headers[DAEMON_HTTP_LEASE_HEADER];
  if (header === undefined) return undefined;
  const runId = req.headers[DAEMON_HTTP_RUN_HEADER];
  if (
    typeof header !== 'string' ||
    !header.trim() ||
    (runId !== undefined && typeof runId !== 'string') ||
    !tenantId ||
    !leaseRegistry
  ) {
    throw new AppError(
      'UNAUTHORIZED',
      'Upload lease requires an admitted tenant and lease registry',
      { reason: UPLOAD_LEASE_REASONS.admissionRequired.reason },
    );
  }
  const leaseId = normalizeRequiredLeaseId(header);
  leaseRegistry.assertUploadLeaseAdmission({ leaseId, tenantId, runId });
  return leaseId;
}

/** The upload command and positionals the auth hook sees, under the ingress signal. */
async function authorizeUpload(
  authorize: AuxiliaryHttpAuthorizer,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ingress: { signal: AbortSignal; commit: <T>(work: () => T) => T },
  positionals: string[],
): Promise<{ tenantId?: string } | null> {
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
  authorize: AuxiliaryHttpAuthorizer,
  leaseRegistry?: LeaseRegistry,
): Promise<void> {
  await runUploadRoute(req, res, authorize, leaseRegistry, [], async (auth, ingress) => {
    const upload = await receiveUpload(req, {
      signal: ingress.signal,
      onBodyBytes: ingress.onAcceptedBodyBytes,
      onBodyComplete: ingress.bodyComplete,
      reserveCapacity: (bytes) => reserveUploadCapacity(auth.tenantId, bytes),
    });
    sendUploadedArtifactResponse(res, upload, auth.tenantId, ingress.commit, auth.leaseId);
  });
}

async function handleUploadPreflight(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AuxiliaryHttpAuthorizer,
  token: string,
  origin: string,
  leaseRegistry?: LeaseRegistry,
): Promise<void> {
  await runUploadRoute(req, res, authorize, leaseRegistry, ['preflight'], async (auth, ingress) => {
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
        tenantId: auth.tenantId,
        leaseId: auth.leaseId,
      },
      (upload) => ingress.commit(() => sendJson(res, { ok: true, ...upload })),
    );
  });
}

async function handleResumableUpload(
  uploadId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AuxiliaryHttpAuthorizer,
  leaseRegistry?: LeaseRegistry,
): Promise<void> {
  await runUploadRoute(
    req,
    res,
    authorize,
    leaseRegistry,
    ['direct', uploadId],
    async (auth, ingress) => {
      const result = await receiveResumableUploadChunk({
        uploadId,
        req,
        tenantId: auth.tenantId,
        leaseId: auth.leaseId,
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
    },
  );
}

async function handleUploadFinalize(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authorize: AuxiliaryHttpAuthorizer,
  leaseRegistry?: LeaseRegistry,
): Promise<void> {
  await runUploadRoute(req, res, authorize, leaseRegistry, ['finalize'], async (auth, ingress) => {
    const body = await readRestJsonBody(req, 64 * 1024, ingress.onAcceptedBodyBytes);
    // The JSON body is fully received: inactivity stops here, so the post-body hash,
    // extraction and registration observe only the aggregate (#4441).
    ingress.bodyComplete();
    const finalize = readUploadFinalizeBody(body);
    sendUploadedArtifactResponse(
      res,
      // The request's ingress signal is threaded through the serialized admission into
      // the post-body hash, the owned extraction stream and artifact materialization.
      await finalizeResumableUpload(
        finalize.uploadId,
        auth.tenantId,
        {
          signal: ingress.signal,
          commit: ingress.commit,
        },
        auth.leaseId,
      ),
      auth.tenantId,
      ingress.commit,
      auth.leaseId,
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
  tenantId: string | undefined,
  commit: <T>(work: () => T) => T,
  leaseId?: string,
): void {
  let registered = false;
  try {
    commit(() => {
      const uploadId = trackUploadedArtifact({
        artifactPath: result.artifactPath,
        tempDir: result.tempDir,
        tenantId,
        leaseId,
        releaseReservation: result.releaseReservation,
      });
      registered = true;
      sendJson(res, { ok: true, uploadId });
    });
  } catch (error) {
    if (!registered) {
      removeStagedUpload(result.tempDir, result.releaseReservation);
    }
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
