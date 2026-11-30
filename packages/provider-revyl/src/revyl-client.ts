import {
  AppError,
  REQUEST_CANCELED_REASONS,
  type AppErrorCode,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import { isLoopbackHostname } from '@agent-device/contracts/loopback-host';
import fs from 'node:fs';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  RevylDeviceSessionStopResponse,
  RevylInstallAccepted,
  RevylInstallStatus,
  RevylSessionArtifactUpload,
  RevylStartDeviceRequest,
  RevylStartDeviceResponse,
  RevylWorkerActionResponse,
  RevylWorkerConnection,
  RevylWorkerHealth,
} from './revyl-types.ts';

export const REVYL_DEFAULT_BACKEND_URL = 'https://backend.revyl.ai';

/**
 * How agent-device names itself to Revyl: as the client on every request, and as the agent on every
 * device-proxy action, which is where Revyl attributes an action to the driver behind it.
 */
const REVYL_ATTRIBUTION = 'agent-device';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_REVYL_RESPONSE_BYTES = 32 * 1024 * 1024;
/** How long `start_device` may take to answer: Revyl assigns a worker and boots the device in it. */
export const REVYL_START_DEVICE_TIMEOUT_MS = 120_000;
const RETRY_DELAYS_MS = [500, 1_500] as const;

/** Device-proxy actions Revyl answers to a GET; every other action is a POST. */
const DEVICE_PROXY_GET_ACTIONS = new Set([
  'screenshot',
  'health',
  'device_info',
  'hierarchy',
  'appearance',
]);

export type RevylClientOptions = Readonly<{
  apiKey: string;
  backendUrl?: string;
  artifactOrigins?: readonly string[];
  clientVersion: string;
  fetch?: typeof fetch;
}>;

/**
 * Request outcomes the Revyl client, deployment and snapshot code all publish. With
 * `REVYL_HTTP_REASONS` below, these rows are the provider-owned reasons this client publishes;
 * `request_canceled` is shared cancellation vocabulary.
 * `missing_provider_credentials` sits with the credential reader instead, which the plugin's eager
 * entry loads before this module exists.
 */
export const REVYL_OUTCOME_REASONS = {
  // Revyl refused the request or the action it carries.
  refused: { reason: 'provider-refused' },
  // Revyl answered in a way agent-device cannot read, such as a body that is not JSON.
  responseInvalid: { reason: 'provider-response-invalid' },
  // agent-device could not confirm the outcome of the request; check the session before retrying.
  unconfirmed: { reason: 'provider-unconfirmed' },
} as const satisfies ReasonTable<'revyl provider'>;

const REVYL_HTTP_REASONS = {
  // Revyl never answered the request, or the connection to its backend failed.
  unreachable: { reason: 'provider-unreachable' },
  // Revyl rejected the credentials on the request.
  authRejected: { reason: 'provider-auth-rejected' },
  // The session the request addresses no longer exists at Revyl.
  sessionGone: { reason: 'provider-session-gone' },
  // Revyl rejected the request because its state conflicts with what it asks for.
  conflict: { reason: 'provider-conflict' },
  // Revyl refused a request it never routed, with a status that settles the failure.
  requestFailed: { reason: 'provider-request-failed' },
  // Revyl gave no response before the request's own deadline passed.
  requestTimeout: { reason: 'request_timeout' },
  // `REVYL_API_URL`, `REVYL_ARTIFACT_ORIGINS`, or a returned artifact URL is not an admitted origin.
  invalidProviderUrl: { reason: 'invalid_provider_url' },
} as const satisfies ReasonTable<'revyl provider'>;

/** The `details.reason` spellings the Revyl client publishes: its HTTP rows and the shared outcomes. */
type RevylProviderReason =
  | (typeof REVYL_HTTP_REASONS)[keyof typeof REVYL_HTTP_REASONS]['reason']
  | (typeof REVYL_OUTCOME_REASONS)[keyof typeof REVYL_OUTCOME_REASONS]['reason'];

/**
 * Which half of the API one request belongs to, which is what a 404 or 410 means. A route that
 * addresses one session or run reports a session Revyl no longer has; a route that starts or
 * authenticates reports a request the backend refused or never routed.
 */
type RevylRoute = 'session' | 'general';

type RevylRequest = Readonly<{
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  timeoutMs?: number;
  /**
   * Defaults to true for GET and false for POST. A POST opts in only when Revyl documents it as
   * idempotent, which `/stop` is; a device action is never replayed.
   */
  retry?: boolean;
  /**
   * Also replays a 500, which the status table reads as unconfirmed. Only `hierarchy` sets it: Revyl
   * answers it with a 500 while the iOS simulator's accessibility service briefly returns nothing,
   * and the read has no side effect to land twice.
   */
  retryServerError?: boolean;
  /** A device-proxy action carries the agent header; an execution-API call does not. */
  workerAction?: boolean;
  /** Defaults to `general`, which never reads a 404 or 410 as a gone session. */
  route?: RevylRoute;
  signal?: AbortSignal;
}>;

type RevylResponse = Readonly<{
  status: number;
  contentType: string | undefined;
  body: Uint8Array;
}>;

/** The Revyl execution API: one origin, one bearer token, typed errors for every failure. */
export type RevylClient = Readonly<{
  backendUrl: string;
  startDevice(
    request: RevylStartDeviceRequest,
    signal?: AbortSignal,
  ): Promise<RevylStartDeviceResponse>;
  getWorkerConnection(workflowRunId: string, signal?: AbortSignal): Promise<RevylWorkerConnection>;
  getWorkerHealth(workflowRunId: string, signal?: AbortSignal): Promise<RevylWorkerHealth>;
  getWorkerHierarchy(workflowRunId: string, signal?: AbortSignal): Promise<string>;
  captureWorkerScreenshot(workflowRunId: string, signal?: AbortSignal): Promise<Uint8Array>;
  workerAction(
    workflowRunId: string,
    action: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<RevylWorkerActionResponse>;
  stopDeviceSession(sessionId: string): Promise<RevylDeviceSessionStopResponse>;
  /** Presigned URLs for one build the session installs. */
  createSessionArtifactUpload(
    sessionId: string,
    fileSize: number,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<RevylSessionArtifactUpload>;
  /**
   * Streams the build file to the presigned URL; the URL carries its own authorization. The caller's
   * signal bounds the upload.
   */
  uploadSessionArtifact(
    uploadUrl: string,
    file: Readonly<{ filePath: string; size: number }>,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void>;
  startInstall(
    workflowRunId: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<RevylInstallAccepted>;
  getInstallStatus(
    workflowRunId: string,
    installId: string,
    signal?: AbortSignal,
  ): Promise<RevylInstallStatus>;
  /** Cheap enough to run on every `connect`: it authenticates without starting a device. */
  verifyCredentials(signal?: AbortSignal): Promise<void>;
}>;

export function createRevylClient(options: RevylClientOptions): RevylClient {
  const backendUrl = resolveRevylBackendUrl(options.backendUrl ?? REVYL_DEFAULT_BACKEND_URL);
  const artifactOrigins = resolveRevylArtifactOrigins(options.artifactOrigins ?? [], backendUrl);
  const fetchImpl = options.fetch ?? fetch;
  const baseHeaders = {
    Authorization: `Bearer ${options.apiKey}`,
    Accept: 'application/json',
    'User-Agent': `agent-device/${options.clientVersion}`,
    'X-Revyl-Client': REVYL_ATTRIBUTION,
  };

  async function send(request: RevylRequest): Promise<RevylResponse> {
    const retry = request.retry ?? request.method === 'GET';
    const attempts = retry ? RETRY_DELAYS_MS.length + 1 : 1;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await sendOnce(backendUrl, fetchImpl, baseHeaders, request);
      if (!isRetryable(request, outcome) || attempt >= attempts || request.signal?.aborted) {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      }
      await sleep(
        RETRY_DELAYS_MS[attempt - 1] ?? 1_500,
        undefined,
        request.signal === undefined ? {} : { signal: request.signal },
      ).catch(() => undefined);
    }
  }

  /** A successful call whose body is JSON, or the typed error its status names. */
  async function json<T>(request: RevylRequest): Promise<T> {
    const response = await send(request);
    assertSuccess(request, response);
    return parseJson<T>(request, response);
  }

  /** A successful call whose body is raw text or bytes; a binary action still reports errors as JSON. */
  async function body(request: RevylRequest): Promise<Uint8Array> {
    const response = await send(request);
    assertSuccess(request, response);
    return response.body;
  }

  function workerRequest(
    workflowRunId: string,
    action: string,
    signal?: AbortSignal,
  ): RevylRequest {
    return {
      method: DEVICE_PROXY_GET_ACTIONS.has(action) ? 'GET' : 'POST',
      path: `/api/v1/execution/device-proxy/${encodeURIComponent(workflowRunId)}/${action}`,
      workerAction: true,
      route: 'session',
      ...(signal === undefined ? {} : { signal }),
    };
  }

  return Object.freeze({
    backendUrl,
    startDevice(request, signal) {
      return json<RevylStartDeviceResponse>({
        method: 'POST',
        path: '/api/v1/execution/start_device',
        body: request,
        timeoutMs: REVYL_START_DEVICE_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
      });
    },
    getWorkerConnection(workflowRunId, signal) {
      return json<RevylWorkerConnection>({
        method: 'GET',
        path: `/api/v1/execution/streaming/worker-connection/${encodeURIComponent(workflowRunId)}`,
        // The route names the run, so Revyl's answer that there is no such run is its answer that the
        // session is gone — the same reading `/stop` and `cancel` get.
        route: 'session',
        // The readiness loop is the poller: it owns the beat and the deadline, so it has to see this
        // answer on the first attempt rather than behind a transport replay.
        retry: false,
        ...(signal === undefined ? {} : { signal }),
      });
    },
    getWorkerHealth(workflowRunId, signal) {
      return json<RevylWorkerHealth>({
        ...workerRequest(workflowRunId, 'health', signal),
        // Revyl answers this with 503 until the worker attaches, which is the not-ready the loop below
        // polls on. A transport replay would hide that answer for two seconds per poll.
        retry: false,
      });
    },
    async getWorkerHierarchy(workflowRunId, signal) {
      return new TextDecoder().decode(
        await body({
          ...workerRequest(workflowRunId, 'hierarchy', signal),
          retryServerError: true,
        }),
      );
    },
    async captureWorkerScreenshot(workflowRunId, signal) {
      return await body(workerRequest(workflowRunId, 'screenshot', signal));
    },
    async workerAction(workflowRunId, action, body, signal) {
      const request = workerRequest(workflowRunId, action, signal);
      const response = await json<RevylWorkerActionResponse>({
        ...request,
        ...(body === undefined ? {} : { body }),
      });
      assertWorkerActionSuccess(request, response);
      return response;
    },
    async stopDeviceSession(sessionId) {
      const response = await json<RevylDeviceSessionStopResponse>({
        method: 'POST',
        path: `/api/v1/execution/device/sessions/${encodeURIComponent(sessionId)}/stop`,
        retry: true,
        route: 'session',
      });
      assertLifecycleAccepted('stop', response);
      return response;
    },
    async createSessionArtifactUpload(sessionId, fileSize, contentType, signal) {
      const upload = await json<RevylSessionArtifactUpload>({
        method: 'POST',
        path: `/api/v1/execution/device-sessions/${encodeURIComponent(sessionId)}/artifacts/upload-url`,
        body: { file_size: fileSize, content_type: contentType },
        route: 'session',
        ...(signal === undefined ? {} : { signal }),
      });
      return {
        upload_url: requireRevylArtifactUrl(upload.upload_url, backendUrl, artifactOrigins),
        download_url: requireRevylArtifactUrl(upload.download_url, backendUrl, artifactOrigins),
      };
    },
    async uploadSessionArtifact(uploadUrl, file, contentType, signal) {
      const admittedUrl = requireRevylArtifactUrl(uploadUrl, backendUrl, artifactOrigins);
      // Node streams a request body only in half-duplex mode, which the DOM `RequestInit` type omits.
      const init: RequestInit & { duplex: 'half' } = {
        method: 'PUT',
        // A presigned PUT needs the length up front; a streamed body would otherwise go chunked.
        headers: { 'Content-Type': contentType, 'Content-Length': String(file.size) },
        body: Readable.toWeb(fs.createReadStream(file.filePath)) as ReadableStream<Uint8Array>,
        duplex: 'half',
        redirect: 'error',
        ...(signal === undefined ? {} : { signal }),
      };
      let response: Response;
      try {
        response = await fetchImpl(admittedUrl, init);
      } catch (error) {
        throw new AppError(
          'COMMAND_FAILED',
          'Revyl storage did not accept the app upload.',
          { reason: REVYL_HTTP_REASONS.unreachable.reason },
          error,
        );
      }
      if (!response.ok) {
        throw new AppError(
          'COMMAND_FAILED',
          `Revyl storage refused the app upload with HTTP ${response.status}.`,
          {
            reason: REVYL_OUTCOME_REASONS.refused.reason,
            status: response.status,
          },
        );
      }
    },
    startInstall(workflowRunId, body, signal) {
      return json<RevylInstallAccepted>({
        ...workerRequest(workflowRunId, 'install_async', signal),
        body,
      });
    },
    getInstallStatus(workflowRunId, installId, signal) {
      return json<RevylInstallStatus>({
        ...workerRequest(workflowRunId, `install_status/${encodeURIComponent(installId)}`, signal),
        method: 'GET',
        // A status read changes nothing, and one 500 from Revyl mid-install would otherwise end an
        // install the worker is still carrying out.
        retryServerError: true,
      });
    },
    async verifyCredentials(signal) {
      await json<unknown>({
        method: 'GET',
        path: '/api/v1/entity/users/get_user_uuid',
        ...(signal === undefined ? {} : { signal }),
      });
    },
  });
}

function requireRevylArtifactUrl(
  value: string,
  backendUrl: string,
  artifactOrigins: ReadonlySet<string>,
): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError('COMMAND_FAILED', 'Revyl artifact URL is invalid.', {
      reason: REVYL_HTTP_REASONS.invalidProviderUrl.reason,
    });
  }
  const loopback = isLoopbackHostname(url.hostname) && url.origin === new URL(backendUrl).origin;
  const ipLiteral = isIP(url.hostname.replace(/^\[(.*)\]$/, '$1')) !== 0;
  if (
    url.username ||
    url.password ||
    (!loopback && (url.protocol !== 'https:' || ipLiteral)) ||
    !artifactOrigins.has(url.origin)
  ) {
    throw new AppError('COMMAND_FAILED', 'Revyl artifact URL is not admitted.', {
      reason: REVYL_HTTP_REASONS.invalidProviderUrl.reason,
      origin: url.origin,
    });
  }
  return url.href;
}

export function resolveRevylArtifactOrigins(
  values: readonly string[],
  backendUrl: string,
): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const value of values) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw invalidArtifactOrigin();
    }
    const loopback = isLoopbackHostname(url.hostname) && url.origin === new URL(backendUrl).origin;
    const ipLiteral = isIP(url.hostname.replace(/^\[(.*)\]$/, '$1')) !== 0;
    if (
      url.origin !== url.href.replace(/\/$/, '') ||
      url.username ||
      url.password ||
      (!loopback && (url.protocol !== 'https:' || ipLiteral))
    ) {
      throw invalidArtifactOrigin();
    }
    origins.add(url.origin);
  }
  return origins;
}

function invalidArtifactOrigin(): AppError {
  return new AppError(
    'INVALID_ARGS',
    'Revyl artifact origins (REVYL_ARTIFACT_ORIGINS or the artifactOrigins option) must be exact HTTPS origins without paths or credentials; loopback HTTP must match the configured Revyl API URL.',
    {
      reason: REVYL_HTTP_REASONS.invalidProviderUrl.reason,
    },
  );
}

async function sendOnce(
  backendUrl: string,
  fetchImpl: typeof fetch,
  baseHeaders: Record<string, string>,
  request: RevylRequest,
): Promise<RevylResponse | Error> {
  const timeout = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  const headers = { ...baseHeaders };
  if (request.workerAction) headers['X-Revyl-Agent'] = REVYL_ATTRIBUTION;
  if (request.body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetchImpl(new URL(request.path, backendUrl), {
      method: request.method,
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      redirect: 'error',
      signal,
    });
    return Object.freeze({
      status: response.status,
      contentType: response.headers.get('content-type') ?? undefined,
      body: await readRevylResponseBody(response),
    });
  } catch (error) {
    if (error instanceof AppError) return error;
    if (request.signal?.aborted) return requestCanceled(request, error);
    if (timeout.aborted) return requestTimedOut(request, error);
    return new AppError(
      'COMMAND_FAILED',
      `Revyl did not answer ${request.method} ${request.path}.`,
      { reason: REVYL_HTTP_REASONS.unreachable.reason, path: request.path },
      error,
    );
  }
}

async function readRevylResponseBody(response: Response): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return new Uint8Array(Buffer.concat(chunks, bytes));
      bytes += value.byteLength;
      if (bytes > MAX_REVYL_RESPONSE_BYTES) {
        throw new AppError('COMMAND_FAILED', 'Revyl response exceeds the size limit.', {
          reason: REVYL_OUTCOME_REASONS.responseInvalid.reason,
          limitBytes: MAX_REVYL_RESPONSE_BYTES,
        });
      }
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * Only a request that never reached Revyl, or a status Revyl marks transient, is replayed. A
 * cancellation is the caller's own answer, and a timeout has already spent the request's budget, so
 * neither is sent again.
 */
function isRetryable(request: RevylRequest, outcome: RevylResponse | Error): boolean {
  if (outcome instanceof Error) {
    return (
      outcome instanceof AppError &&
      outcome.details?.reason === REVYL_HTTP_REASONS.unreachable.reason
    );
  }
  if (request.retryServerError === true && outcome.status === 500) return true;
  return revylFailure(request.route ?? 'general', outcome.status).retryable;
}

function requestCanceled(request: RevylRequest, cause: unknown): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `Revyl request ${request.method} ${request.path} was canceled.`,
    { reason: REQUEST_CANCELED_REASONS.canceled.reason, path: request.path },
    cause,
  );
}

function requestTimedOut(request: RevylRequest, cause: unknown): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `Revyl request ${request.method} ${request.path} got no response within ${
      request.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    } ms.`,
    {
      reason: REVYL_HTTP_REASONS.requestTimeout.reason,
      path: request.path,
      hint: 'Revyl may have carried out the request. Check the session before retrying it.',
    },
    cause,
  );
}

/** A non-2xx answer becomes the typed error its status names, with Revyl's own detail attached. */
function assertSuccess(request: RevylRequest, response: RevylResponse): void {
  if (response.status >= 200 && response.status < 300) return;
  const detail = responseDetail(response);
  const failure = revylFailure(request.route ?? 'general', response.status);
  const details: Record<string, unknown> = {
    reason: failure.reason,
    path: request.path,
    providerStatus: response.status,
  };
  if (detail !== undefined) details.providerDetail = detail;
  if (failure.uncertain) {
    details.hint = `Revyl did not confirm ${request.method} ${request.path}; the action may have landed.`;
  }
  throw new AppError(
    failure.code,
    `Revyl request ${request.method} ${request.path} failed with HTTP ${response.status}${
      detail === undefined ? '' : `: ${detail}`
    }`,
    details,
  );
}

/**
 * Revyl's `/stop` answer names the verdict it reached, and a 200 that says `success: false` or
 * `request_accepted: false` is a refusal the caller still has to act on: the session is rented
 * either way.
 */
function assertLifecycleAccepted(
  operation: 'stop',
  response: RevylDeviceSessionStopResponse,
): void {
  if (response.success === true && (response.request_accepted ?? true) === true) return;
  const message = typeof response.message === 'string' ? response.message : undefined;
  throw new AppError(
    'COMMAND_FAILED',
    `Revyl did not stop the session${message === undefined ? '' : `: ${message}`}`,
    {
      reason: REVYL_OUTCOME_REASONS.refused.reason,
      operation,
      ...(message === undefined ? {} : { providerDetail: message }),
      hint: 'The Revyl session may still be rented. End it from Revyl if it stays listed.',
    },
  );
}

/**
 * A device-proxy action reports a refusal inside a 200 body, and `install` is the one action that
 * spells its success field with a capital, so both spellings are read.
 *
 * A body that names no verdict at all is read as success, which is what Revyl's own driver does: its
 * `buildActionResult` starts from `Success: true` and only overwrites it when the worker answered
 * `success: false`. A body that carries an error without a verdict is not read that way, since a
 * worker that names a failure did not perform the action.
 */
function assertWorkerActionSuccess(
  request: RevylRequest,
  response: RevylWorkerActionResponse,
): void {
  const error =
    typeof response.error === 'string' && response.error !== '' ? response.error : undefined;
  const succeeded = response.success ?? response.Success;
  if (succeeded !== false && error === undefined) return;
  throw new AppError(
    'COMMAND_FAILED',
    `Revyl rejected the ${lastPathSegment(request.path)} action${
      error === undefined ? '' : `: ${error}`
    }`,
    {
      reason:
        response.execution_uncertain === true
          ? REVYL_OUTCOME_REASONS.unconfirmed.reason
          : REVYL_OUTCOME_REASONS.refused.reason,
      path: request.path,
      ...(error === undefined ? {} : { providerDetail: error }),
    },
  );
}

function lastPathSegment(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** Revyl reports the same refusal as `detail`, `detail.error`, `message` or `error`. */
function responseDetail(response: RevylResponse): string | undefined {
  const parsed = parseJsonObject(response);
  if (parsed === undefined) return undefined;
  for (const candidate of [parsed.detail, parsed.message, parsed.error]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate.slice(0, 500);
    if (isRecord(candidate) && typeof candidate.error === 'string' && candidate.error.length > 0) {
      return candidate.error.slice(0, 500);
    }
  }
  return undefined;
}

function parseJsonObject(response: RevylResponse): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(response.body));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseJson<T>(request: RevylRequest, response: RevylResponse): T {
  try {
    return JSON.parse(new TextDecoder().decode(response.body)) as T;
  } catch (error) {
    throw new AppError(
      'COMMAND_FAILED',
      `Revyl returned a response to ${request.method} ${request.path} that is not JSON (HTTP ${response.status}).`,
      { reason: REVYL_OUTCOME_REASONS.responseInvalid.reason, path: request.path },
      error,
    );
  }
}

/**
 * What one Revyl status means, in one place: the code and reason the failure carries, whether the
 * answer left the verdict unknown, and whether the transport may replay the request. Statuses Revyl
 * has no rule for read as a plain failed request.
 */
type RevylStatusVerdict = Readonly<{
  code: AppErrorCode;
  reason: RevylProviderReason;
  /** Revyl left it unknown whether the request landed, which is what a hint has to say. */
  uncertain: boolean;
  /** Replaying the request is safe and may succeed, which is what the retry budget is for. */
  retryable: boolean;
}>;

const REVYL_REQUEST_FAILED: RevylStatusVerdict = {
  code: 'COMMAND_FAILED',
  reason: REVYL_HTTP_REASONS.requestFailed.reason,
  uncertain: false,
  retryable: false,
};

/** A server error Revyl has no rule for: the request went in, the verdict did not come back. */
const REVYL_SERVER_ERROR: RevylStatusVerdict = {
  code: 'COMMAND_FAILED',
  reason: REVYL_OUTCOME_REASONS.unconfirmed.reason,
  uncertain: true,
  retryable: false,
};

/** One table for every status Revyl answers with, so no second classifier reads the same ranges. */
const REVYL_STATUS_VERDICTS: Readonly<Record<number, RevylStatusVerdict>> = {
  400: REVYL_REQUEST_FAILED,
  401: {
    code: 'UNAUTHORIZED',
    reason: REVYL_HTTP_REASONS.authRejected.reason,
    uncertain: false,
    retryable: false,
  },
  403: {
    code: 'UNAUTHORIZED',
    reason: REVYL_HTTP_REASONS.authRejected.reason,
    uncertain: false,
    retryable: false,
  },
  404: {
    code: 'SESSION_NOT_FOUND',
    reason: REVYL_HTTP_REASONS.sessionGone.reason,
    uncertain: false,
    retryable: false,
  },
  408: {
    code: 'COMMAND_FAILED',
    reason: REVYL_OUTCOME_REASONS.unconfirmed.reason,
    uncertain: true,
    retryable: false,
  },
  409: {
    code: 'COMMAND_FAILED',
    reason: REVYL_HTTP_REASONS.conflict.reason,
    uncertain: false,
    retryable: false,
  },
  410: {
    code: 'SESSION_NOT_FOUND',
    reason: REVYL_HTTP_REASONS.sessionGone.reason,
    uncertain: false,
    retryable: false,
  },
  500: {
    code: 'COMMAND_FAILED',
    reason: REVYL_OUTCOME_REASONS.unconfirmed.reason,
    uncertain: true,
    retryable: false,
  },
  502: {
    code: 'COMMAND_FAILED',
    reason: REVYL_OUTCOME_REASONS.unconfirmed.reason,
    uncertain: true,
    retryable: true,
  },
  503: {
    code: 'COMMAND_FAILED',
    reason: REVYL_OUTCOME_REASONS.unconfirmed.reason,
    uncertain: true,
    retryable: true,
  },
  504: {
    code: 'COMMAND_FAILED',
    reason: REVYL_OUTCOME_REASONS.unconfirmed.reason,
    uncertain: true,
    retryable: true,
  },
};

/**
 * The verdict one status carries, read together with the route that answered. `sessionGone` is only
 * ever a session route's answer: a 404 from `start_device` or the credential check is a request the
 * backend did not route, not a session that ended, and reading it as one sends the user to run `open`
 * on a session they already have.
 */
function revylFailure(route: RevylRoute, status: number): RevylStatusVerdict {
  const verdict =
    REVYL_STATUS_VERDICTS[status] ?? (status >= 500 ? REVYL_SERVER_ERROR : REVYL_REQUEST_FAILED);
  if (verdict.reason === REVYL_HTTP_REASONS.sessionGone.reason && route !== 'session')
    return REVYL_REQUEST_FAILED;
  return verdict;
}

/**
 * Whether a failure is Revyl's answer that it did not carry the request out: a settled status from the
 * table above, read off the failure's own details. Anything else — an unconfirmed status, a lost
 * answer, an unreachable backend, a cancellation, or a throw with no status at all — leaves it unknown
 * whether the request landed, which is what a caller cleaning up after a side-effecting request has to
 * assume the worst about.
 */
export function revylFailureRefusedTheRequest(error: unknown): boolean {
  const status = error instanceof AppError ? error.details?.providerStatus : undefined;
  return typeof status === 'number' && !revylFailure('general', status).uncertain;
}

/**
 * Whether a failure is Revyl's "no such session" (a session route's 404 or 410). A stop that meets
 * it has already been answered: the session is gone, which is released. Every cleanup path reads it
 * the same way.
 */
export function isRevylSessionGone(error: unknown): boolean {
  return (
    error instanceof AppError && error.details?.reason === REVYL_HTTP_REASONS.sessionGone.reason
  );
}

/** HTTPS everywhere; plain HTTP only on loopback, and never with credentials, query, or fragment. */
export function resolveRevylBackendUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('INVALID_ARGS', 'REVYL_API_URL is not a valid URL.', {
      reason: REVYL_HTTP_REASONS.invalidProviderUrl.reason,
    });
  }
  const loopback = isLoopbackHostname(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new AppError(
      'INVALID_ARGS',
      'REVYL_API_URL must use HTTPS; plain HTTP is allowed only on loopback.',
      {
        reason: REVYL_HTTP_REASONS.invalidProviderUrl.reason,
        hint: 'Example: https://backend.revyl.ai',
      },
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new AppError(
      'INVALID_ARGS',
      'REVYL_API_URL must be an origin without credentials, query, or fragment.',
      { reason: REVYL_HTTP_REASONS.invalidProviderUrl.reason },
    );
  }
  return url.origin;
}
