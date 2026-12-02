import type { LeaseLifecycleProvider } from '@agent-device/contracts/device';
// The daemon's HTTP listener: what the socket answers when a request arrives.
// `/health`, the auxiliary route dispatch (host admin, upload, artifacts,
// request diagnostics), and the `/rpc` flow live here as one named unit per
// question the flow asks: envelope validation, request admission, the
// request's cancellation lifetime, and invocation. The envelope framing lives
// in `http-rpc-envelope.ts`, the authorization decisions in
// `http-authorization.ts`, and the RPC method vocabulary in `http-rpc-methods.ts`.
import { responseDisconnectSignal } from './response-disconnect-signal.ts';
import type { DaemonResponse, DaemonResponseData } from '@agent-device/kernel/contracts';
import { AsyncResource } from 'node:async_hooks';
import http from 'node:http';
import { TLSSocket } from 'node:tls';
import { randomUUID } from 'node:crypto';
import type {
  DiagnosticsRecordRef,
  NormalizedError,
  ReasonTable,
} from '@agent-device/kernel/errors';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import { LEASE_BACKENDS } from '@agent-device/kernel/contracts';
import { isRecord } from '@agent-device/kernel/record';
import type { DaemonInvokeFn, DaemonRequest } from '../../core/daemon-request.ts';
import { withDisplacedLeaseClaims } from '../../core/lease-context.ts';
import { screenshotWireData } from '../../core/capture-output-ownership.ts';
import {
  isReadOnlyRequest,
  resolveDaemonRequestResultDeadlineMs,
} from '../../core/daemon-command-registry.ts';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  clearRequestAbortRegistration,
  markRequestCanceled,
  registerRequestAbort,
  resolveRequestTrackingId,
  withRequestProgressSink,
} from '@agent-device/host-kit/request';
import {
  buildDaemonHealthPayload,
  normalizeDaemonPublicOrigin,
  nodeHttpRequestUrl,
  DAEMON_HTTP_CHECKED_RPC_CAPABILITY,
  DAEMON_HTTP_CHECKED_RPC_ROUTE,
  DAEMON_HTTP_NETWORK_ACCESS_HEADER,
  type CheckedRpcProtocolRefusal,
  DAEMON_REQUEST_MAX_BYTES,
  DAEMON_RPC_PREAUTH_MAX_ID_LENGTH,
  DAEMON_RPC_PREAUTH_TIMEOUT_MS,
} from '@agent-device/contracts/daemon-http';
import { readVersion } from '@agent-device/host-kit/version';
import { readHostCpuArch } from '@agent-device/host-kit/process';
import { shouldStreamRequestProgress } from '@agent-device/daemon-contracts/request-progress-protocol';
import type { DaemonCapability } from '@agent-device/daemon-contracts/daemon-resolution';
import { statusCodeForNormalizedError } from '../http-errors.ts';
import { tryHandleUploadHttpRoute } from '../upload-http.ts';
import {
  DAEMON_HTTP_CONNECTIONS_CHECKING_INTERVAL_MS,
  DAEMON_HTTP_HEADERS_TIMEOUT_MS,
  UPLOAD_AGGREGATE_SOCKET_MARGIN_MS,
  UPLOAD_TRANSFER_AGGREGATE_TIMEOUT_MS,
  requestTimeoutBehindUploads,
} from './ingress-budget.ts';
import { tryHandleDownloadableArtifactHttpRoute } from '../downloadable-artifact-http.ts';
import { tryHandleRequestDiagnosticsHttpRoute } from '../request-diagnostics-http.ts';
import { tryHandleHostAdminHttpRoute } from '../host-lease-http.ts';
import type { SessionStore } from '../../core/session-store.ts';
import type { LeaseRegistry } from '../../resources/lease-registry.ts';
import {
  createAuxiliaryHttpAuthorizer,
  enforceDaemonToken,
  loadHttpAuthHook,
  restrictRemoteHttpRequest,
  resolveToken,
  runHttpAuthHook,
  type HttpAuthHook,
} from './http-authorization.ts';
import {
  createRpcError,
  jsonRpcCodeForNormalizedError,
  sendJson,
  writeProgressEnvelope,
  writeRpcResponseEnvelope,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './http-rpc-envelope.ts';
import {
  isCommandRpcMethod,
  methodToDaemonRequest,
  SUPPORTED_RPC_METHODS,
} from './http-rpc-methods.ts';
import {
  resolveTrustedTenant,
  tenantTrustRejectionError,
  type TenantTrustDecision,
} from './tenant-trust.ts';
import { refuseStaleDaemonInstance } from './http-instance-precondition.ts';
import {
  readCheckedRpcProtocolRefusal,
  refuseCheckedRpcCredential,
  sendCheckedRpcProtocolRefusal,
  withUnregisteredTrackingId,
} from './http-checked-rpc.ts';
import type { HostedAuxiliaryAdmission } from '../hosted-attachment-admission.ts';

const MAX_HTTP_RPC_BODY_BYTES = DAEMON_REQUEST_MAX_BYTES;
const MAX_IN_FLIGHT_RPC_BODY_BYTES = 128 * 1024 * 1024;
const MAX_RPC_PREAUTH_REQUESTS = 128;
const DAEMON_RPC_INGRESS_REASONS = {
  // The daemon has no free slot to receive and authenticate another RPC request.
  preauthCapacityExceeded: { reason: 'RPC_PREAUTH_CAPACITY_EXCEEDED' },
  // The RPC body or authentication did not finish before its preauthorization deadline, so nothing was dispatched.
  preauthDeadlineExceeded: { reason: 'RPC_PREAUTH_DEADLINE_EXCEEDED' },
} as const satisfies ReasonTable<'RPC ingress'>;
type RpcIngressBudget = { bytes: number; preauthRequests: number };
/** What this daemon serves over HTTP beyond the base RPC contract, as `/health` advertises it. */
const DAEMON_HTTP_CAPABILITIES: readonly DaemonCapability[] = [
  'script-artifacts',
  DAEMON_HTTP_CHECKED_RPC_CAPABILITY,
  'lease-admission',
  'android-dp-coordinates',
  'session-lease-id',
];

export async function createDaemonHttpServer(options: {
  handleRequest: DaemonInvokeFn;
  leaseRegistry?: LeaseRegistry;
  hostAdminEnabled?: boolean;
  admitAuxiliary?: HostedAuxiliaryAdmission;
  sessionStore?: SessionStore;
  startupRecovered?: Promise<void>;
  leaseLifecycleProvider?: LeaseLifecycleProvider;
  endSessionsForLease?: (leaseId: string) => Promise<void>;
  token?: string;
  /** Fixed public origin for upload tickets. */
  publicOrigin?: string;
  retainArtifacts?: boolean;
  /** The runtime host's environment: read for the auth hook and handed to the download archive. */
  env: NodeJS.ProcessEnv;
  /** The runtime host's working directory, the base for resolving the auth hook module. */
  cwd: string;
  /**
   * Resolves a request diagnostics record path for the `/sessions/.../requests/...`
   * route (#1801). Omitted by embedded servers with no session store; the route
   * then does not exist and a remote caller is told the record is unavailable
   * rather than handed a daemon-host path.
   */
  resolveRequestDiagnosticsPath?: (
    ref: DiagnosticsRecordRef,
    directory: 'request-records' | 'requests-unleased',
  ) => string;
  /**
   * Hears about a `/rpc` flow rejection this server answered itself, because no part of the flow
   * reached the answer. The daemon-level sinks live in the runtime, outside any request, so the
   * runtime injects them; an embedded server with no log and no stderr of its own omits this and
   * still refuses the call.
   */
  onUnownedRequestFailure?: (failure: NormalizedError) => void;
}): Promise<http.Server> {
  const publicOrigin =
    options.publicOrigin === undefined
      ? undefined
      : normalizeDaemonPublicOrigin(options.publicOrigin);
  const instanceId = randomUUID();
  const hostArch = await readHostCpuArch();
  const leaseBackends = LEASE_BACKENDS.filter(
    (backend) => backend !== 'macos-app' || process.platform === 'darwin',
  );
  const environment = options.env;
  const authHook = await loadHttpAuthHook(environment, options.cwd);
  const authorizeAuxiliary = createAuxiliaryHttpAuthorizer({
    authHook,
    expectedToken: options.token,
    admitAttachment: options.admitAuxiliary,
  });
  const {
    handleRequest,
    token,
    retainArtifacts = false,
    resolveRequestDiagnosticsPath,
    onUnownedRequestFailure,
  } = options;
  const rpcIngressBudget: RpcIngressBudget = { bytes: 0, preauthRequests: 0 };
  const onRequest = AsyncResource.bind((req: http.IncomingMessage, res: http.ServerResponse) => {
    const ingressUrl = nodeHttpRequestUrl(req.url, req.rawHeaders, req.socket instanceof TLSSocket);
    if (!ingressUrl) {
      res.writeHead(400);
      res.end();
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify(
          buildDaemonHealthPayload('agent-device-daemon', readVersion(), {
            instanceId,
            capabilities: DAEMON_HTTP_CAPABILITIES,
            hostArch,
            leaseBackends,
          }),
        ),
      );
      return;
    }

    if (
      options.hostAdminEnabled !== false &&
      token &&
      options.leaseRegistry &&
      tryHandleHostAdminHttpRoute({
        req,
        res,
        expectedToken: token,
        registry: options.leaseRegistry,
        startupRecovered: options.startupRecovered,
        leaseLifecycleProvider: options.leaseLifecycleProvider,
        endSessionsForLease: options.endSessionsForLease,
      })
    ) {
      return;
    }

    if (
      tryHandleUploadHttpRoute({
        req,
        res,
        leaseRegistry: options.leaseRegistry,
        token: resolveToken({}, req.headers),
        origin: publicOrigin ?? ingressUrl.origin,
        leaseRegistry: options.leaseRegistry,
        sessionStore: options.sessionStore,
        authorize: authorizeAuxiliary,
      })
    ) {
      return;
    }

    if (
      tryHandleDownloadableArtifactHttpRoute({
        req,
        res,
        leaseRegistry: options.leaseRegistry,
        retainArtifacts,
        hostEnv: environment,
        authorize: authorizeAuxiliary,
      })
    ) {
      return;
    }

    if (
      resolveRequestDiagnosticsPath &&
      tryHandleRequestDiagnosticsHttpRoute({
        req,
        res,
        resolveRecordPath: resolveRequestDiagnosticsPath,
        authorize: async (request) => await authorizeAuxiliary(request, options.leaseRegistry),
      })
    ) {
      return;
    }

    const checked = req.url === DAEMON_HTTP_CHECKED_RPC_ROUTE;
    if (req.method !== 'POST' || (req.url !== '/rpc' && !checked)) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }

    readRpcRequestBody(
      req,
      res,
      rpcIngressBudget,
      (body, release, preauthSignal, finishPreauth) => {
        // The flow owns this request's lifetime, so this call site must neither hold lifetime state
        // nor re-run it; the `catch` reports the failure to the daemon-level sink and answers. That
        // answer is load-bearing: the daemon exits on an `unhandledRejection`, so a rejection dropped
        // here would let any process that reaches the port stop the daemon with one request body.
        void handleRpcRequest({
          req,
          res,
          body,
          authHook,
          expectedToken: token,
          instanceId,
          handleRequest,
          checked,
          preauthSignal,
          finishPreauth,
        })
          .catch((error: unknown) => {
            sendUnownedRpcRequestFailure(res, onUnownedRequestFailure, error);
          })
          .finally(release);
      },
    );
  });
  // Socket ingress ceilings from one owner (ingress-budget.ts). They bound socket ingress
  // only; RPC execution keeps its own deadlines. The header ceiling acts before admission
  // and per connection: when a later pipelined header block expires, Node closes the whole
  // socket, including earlier answers still owned on it. No upload owner exists yet at that
  // point, so this stays socket-wide by design.
  const server = http.createServer(
    {
      headersTimeout: DAEMON_HTTP_HEADERS_TIMEOUT_MS,
      requestTimeout: requestTimeoutBehindUploads({
        headersTimeoutMs: DAEMON_HTTP_HEADERS_TIMEOUT_MS,
        connectionsCheckingIntervalMs: DAEMON_HTTP_CONNECTIONS_CHECKING_INTERVAL_MS,
        uploadAggregateMs: UPLOAD_TRANSFER_AGGREGATE_TIMEOUT_MS,
        marginMs: UPLOAD_AGGREGATE_SOCKET_MARGIN_MS,
      }),
      connectionsCheckingInterval: DAEMON_HTTP_CONNECTIONS_CHECKING_INTERVAL_MS,
    },
    onRequest,
  );
  return server;
}

/** Accumulates one `/rpc` body and hands it to the flow once the stream ends. */
function readRpcRequestBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  budget: RpcIngressBudget,
  onBody: (
    body: string,
    release: () => void,
    preauthSignal: AbortSignal,
    finishPreauth: () => void,
  ) => void,
): void {
  if (budget.preauthRequests >= MAX_RPC_PREAUTH_REQUESTS) {
    res.setHeader('connection', 'close');
    sendRpcPreauthRefusal(
      res,
      null,
      503,
      'RPC preauthorization capacity exceeded',
      DAEMON_RPC_INGRESS_REASONS.preauthCapacityExceeded.reason,
    );
    return;
  }
  budget.preauthRequests += 1;
  const preauth = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    preauth.abort(new Error('RPC ingress deadline exceeded'));
    release();
    if (!res.headersSent && !res.writableEnded) {
      res.once('finish', () => req.destroy());
      sendRpcPreauthRefusal(
        res,
        bodyComplete ? readCompletedRpcId(body) : null,
        408,
        'RPC ingress deadline exceeded',
        DAEMON_RPC_INGRESS_REASONS.preauthDeadlineExceeded.reason,
      );
    } else {
      req.destroy();
    }
  }, DAEMON_RPC_PREAUTH_TIMEOUT_MS);
  const finishPreauth = () => {
    if (deadline === undefined) return;
    clearTimeout(deadline);
    deadline = undefined;
    budget.preauthRequests -= 1;
    res.off('close', release);
  };
  let body = '';
  let bodyBytes = 0;
  let released = false;
  let bodyComplete = false;
  const release = () => {
    if (released) return;
    released = true;
    finishPreauth();
    budget.bytes -= bodyBytes;
  };
  req.setEncoding('utf8');
  req.on('data', (chunk: string) => {
    if (released) return;
    const bytes = Buffer.byteLength(chunk, 'utf8');
    if (
      bodyBytes + bytes > MAX_HTTP_RPC_BODY_BYTES ||
      budget.bytes + bytes > MAX_IN_FLIGHT_RPC_BODY_BYTES
    ) {
      req.destroy(new Error('request too large'));
      return;
    }
    bodyBytes += bytes;
    budget.bytes += bytes;
    body += chunk;
  });

  req.on('error', () => {
    if (!bodyComplete) release();
    if (!res.headersSent && !res.writableEnded) {
      sendRpcRefusal(res, rpcParseErrorRefusal());
    }
  });
  res.once('close', release);

  req.on(
    'end',
    AsyncResource.bind(() => {
      if (released) return;
      bodyComplete = true;
      onBody(body, release, preauth.signal, finishPreauth);
    }),
  );
}

function sendRpcPreauthRefusal(
  res: http.ServerResponse,
  id: string | number | null,
  status: number,
  message: string,
  reason: string,
): void {
  const error = normalizeError(
    new AppError('COMMAND_FAILED', message, { reason, dispatched: 'no', retriable: true }),
  );
  sendRpcRefusal(res, rpcRefusal(id, -32000, error.message, status, error));
}

function readCompletedRpcId(body: string): string | number | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed)) return null;
    const id = parsed.id;
    if (typeof id === 'string') return id.length <= DAEMON_RPC_PREAUTH_MAX_ID_LENGTH ? id : null;
    if (typeof id === 'number') return Number.isFinite(id) ? id : null;
  } catch {
    // An incomplete or malformed body has no request id to preserve.
  }
  return null;
}

// The `/rpc` flow, in the order it runs: the envelope decides whether this body is a
// call at all; admission decides whether its caller may run it; the lifetime owns the
// tracking id and cancellation from that moment to cleanup; invocation runs the
// request and answers, ending the lifetime.

/** One `/rpc` call: validate the envelope, admit the request, run it, answer for it. */
async function handleRpcRequest(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  body: string;
  authHook: HttpAuthHook | null;
  expectedToken: string | undefined;
  instanceId: string;
  handleRequest: DaemonInvokeFn;
  /** The call came on the checked route, so its protocol is checked before dispatch. */
  checked: boolean;
  preauthSignal: AbortSignal;
  finishPreauth: () => void;
}): Promise<void> {
  const {
    req,
    res,
    body,
    authHook,
    expectedToken,
    instanceId,
    handleRequest,
    checked,
    preauthSignal,
    finishPreauth,
  } = params;
  // A checked call proves its credential before anything reads its protocol or method. One on
  // another protocol then takes the `/rpc` flow and is refused only once every auth gate passed.
  if (checked && refuseCheckedRpcCredential(req, res, body, expectedToken)) return;
  const protocolRefusal = readCheckedRpcProtocolRefusal(req, checked);
  const validated = validateRpcRequestEnvelope(body);
  if (!validated.ok) {
    sendRpcRefusal(res, validated.refusal);
    return;
  }

  const lifetime = beginRpcRequestLifetime({ req, res, rpcId: validated.rpcRequest.id });
  // The `finally` below is the flow's only cleanup for a call that never reached an
  // invocation: unsound method params or a duplicate tracking id. An invoked request
  // releases its own lifetime as the last step of answering, before anything observing the
  // socket gets a turn.
  try {
    const admission = await admitRpcRequest({
      req,
      res,
      authHook,
      expectedToken,
      instanceId,
      rpcRequest: validated.rpcRequest,
      method: validated.method,
      params: validated.params,
      lifetime,
      protocolRefusal,
      preauthSignal,
    });
    finishPreauth();
    if (admission.outcome !== 'admitted') {
      if (admission.outcome === 'rejected') {
        sendRpcRefusal(res, admission.refusal);
      }
      return;
    }

    preauthSignal.throwIfAborted();

    lifetime.watchForClientDisconnect();
    await invokeAdmittedRpcRequest({
      res,
      rpcRequest: validated.rpcRequest,
      daemonRequest: admission.daemonRequest,
      handleRequest,
      lifetime,
    });
  } catch (error) {
    // Reached only when the call never got as far as an invocation: unsound method params
    // or a duplicate tracking id. The failure answer is on its way, so a socket closing
    // after it is not a client walking out on work still in flight.
    lifetime.markHandlerCompleted();
    if (!res.writableEnded)
      sendRpcRequestFailure(res, validated.rpcRequest.id, normalizeError(error));
  } finally {
    lifetime.release();
  }
}

// Is this POST body a JSON-RPC call this daemon answers? Only the envelope's own
// soundness is decided here: which methods exist and how their params become a
// `DaemonRequest` belongs to `http-rpc-methods.ts`, and whether the caller may run
// it belongs to the admission gate below.

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/** One way to refuse a `/rpc` call: the envelope to answer with and the status its code prescribes. */
type RpcRefusal = {
  response: JsonRpcResponse;
  statusCode: number;
};

/** The envelope's verdict on one `/rpc` body, before anyone asks whether it may run. */
type RpcEnvelopeVerdict =
  | {
      ok: true;
      rpcRequest: JsonRpcRequest;
      /** The method named by a sound envelope, which the method vocabulary recognizes. */
      method: string;
      params: Record<string, unknown>;
    }
  | { ok: false; refusal: RpcRefusal };

/**
 * Parses and validates one `/rpc` body. A body that is not JSON gets the same -32700 answer
 * the socket's `error` listener gives a stream that breaks before it ends. A body that parses as
 * anything but one object — `null`, a number, a string, an array — is refused as -32600 before
 * anything reads a property off it: reading through `null` throws, and that throw has no call to
 * answer for.
 */
function validateRpcRequestEnvelope(body: string): RpcEnvelopeVerdict {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, refusal: rpcParseErrorRefusal() };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      refusal: rpcRefusal(null, INVALID_REQUEST, 'Invalid Request', 400),
    };
  }
  const rpcRequest = parsed as JsonRpcRequest;

  const refused = (code: number, message: string, statusCode: number): RpcEnvelopeVerdict => ({
    ok: false,
    refusal: rpcRefusal(rpcRequest.id ?? null, code, message, statusCode),
  });

  if (rpcRequest.jsonrpc !== '2.0' || typeof rpcRequest.method !== 'string') {
    return refused(INVALID_REQUEST, 'Invalid Request', 400);
  }
  if (!SUPPORTED_RPC_METHODS.has(rpcRequest.method)) {
    return refused(METHOD_NOT_FOUND, `Method not found: ${rpcRequest.method}`, 404);
  }
  if (!rpcRequest.params || typeof rpcRequest.params !== 'object') {
    return refused(INVALID_PARAMS, 'Invalid params', 400);
  }
  return {
    ok: true,
    rpcRequest,
    method: rpcRequest.method,
    params: rpcRequest.params as Record<string, unknown>,
  };
}

/** The -32700 answer for a body that never parsed: a truncated stream, or one that was
 * never JSON at all. */
function rpcParseErrorRefusal(): RpcRefusal {
  return rpcRefusal(null, PARSE_ERROR, 'Parse error', 400);
}

/** Frames a refusal for the call named by `requestId`; `data` becomes the envelope's `data`. */
function rpcRefusal(
  requestId: JsonRpcRequest['id'],
  code: number,
  message: string,
  statusCode: number,
  data?: Record<string, unknown>,
): RpcRefusal {
  return {
    response: createRpcError(requestId ?? null, code, message, data),
    statusCode,
  };
}

/** Puts a refusal on the wire with the status it carries. */
function sendRpcRefusal(res: http.ServerResponse, refusal: RpcRefusal): void {
  sendJson(res, refusal.response, refusal.statusCode);
}

// What happens to one RPC request's cancellation state between admission and cleanup? The
// tracking id, the request-scoped AbortSignal registration, the client-disconnect watch, and
// the release that ends them live together below.

/**
 * One RPC request's cancellation lifetime: opened when its envelope is sound, watched until the
 * handler answers, released once the answer is on the wire. `release` is idempotent and safe
 * before `admit`, so a call that was never admitted still cleans up from one place.
 */
type RpcRequestLifetime = {
  signal: AbortSignal;
  /**
   * Stamps the daemon's request tracking id into `meta` and registers the request's AbortSignal
   * under it. An id already in flight throws `duplicate_request_id` from here, so the caller
   * that loses the race never reaches the auth gate with it.
   */
  admit(daemonRequest: DaemonRequest): DaemonRequest;
  /**
   * Watches for the client vanishing while its handler is still working, and marks the request
   * canceled when it does. Once `markHandlerCompleted` has run, a closing response is a finished
   * answer rather than a walked-out client, so nothing is marked.
   */
  watchForClientDisconnect(): void;
  /**
   * Ends the window in which a closing response means "the client left" rather than "the answer
   * finished". The invocation calls it the moment the handler returns, before the answer is
   * written, so a disconnect during the final write is not a cancellation.
   */
  markHandlerCompleted(): void;
  /** Ends the registration. Safe to call more than once, and before `admit`. */
  release(): void;
};

function beginRpcRequestLifetime(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  /** The RPC call id, the fallback seed when the request carries no tracking id. */
  rpcId: unknown;
}): RpcRequestLifetime {
  const { req, res, rpcId } = params;
  let requestId: string | undefined;
  let abortRegistration: ReturnType<typeof registerRequestAbort>;
  let handlerCompleted = false;
  let canceledInFlight = false;
  const disconnectSignal = responseDisconnectSignal(req, res);
  let onClientGone: (() => void) | undefined;

  const markCanceledIfResponseIncomplete = () => {
    if (handlerCompleted || canceledInFlight) return;
    canceledInFlight = true;
    markRequestCanceled(requestId);
    emitDiagnostic({
      level: 'warn',
      phase: 'request_client_disconnected',
      data: {
        requestId,
      },
    });
  };

  return {
    signal: disconnectSignal,
    admit(daemonRequest) {
      requestId = resolveRequestTrackingId(daemonRequest.meta?.requestId, rpcId);
      abortRegistration = registerRequestAbort(requestId, undefined, {
        resultDeadlineMs: resolveDaemonRequestResultDeadlineMs(daemonRequest),
        readOnly: isReadOnlyRequest(daemonRequest),
      });
      return {
        ...daemonRequest,
        meta: { ...daemonRequest.meta, requestId },
      };
    },
    watchForClientDisconnect() {
      onClientGone = AsyncResource.bind(markCanceledIfResponseIncomplete);
      disconnectSignal.addEventListener('abort', onClientGone, { once: true });
      if (disconnectSignal.aborted) {
        markCanceledIfResponseIncomplete();
      }
    },
    markHandlerCompleted() {
      handlerCompleted = true;
    },
    release() {
      if (onClientGone) disconnectSignal.removeEventListener('abort', onClientGone);
      clearRequestAbortRegistration(abortRegistration);
    },
  };
}

// May the caller of a validated RPC call run this command, and as which tenant, with which
// surfaces available? The individual decisions belong to `http-authorization.ts`,
// `tenant-trust.ts`, and `http-instance-precondition.ts`; the gate below owns the ORDER `/rpc`
// asks them in. That order is the security contract: an unattested tenant is refused before the
// token is compared, and a stale daemon instance after it.

/**
 * The gate's answer for one validated call. `answered` is a refusal that wrote its own 409 and
 * header, the stale daemon instance or a checked call's protocol: nothing else may be written.
 */
type RpcRequestAdmission =
  | { outcome: 'admitted'; daemonRequest: DaemonRequest }
  | { outcome: 'rejected'; refusal: RpcRefusal }
  | { outcome: 'answered' };

/**
 * Turns a validated call into a request its caller may run. The tracking-id registration runs
 * ahead of the gates on purpose, so a request id already in flight is refused as
 * `duplicate_request_id` before the operator's hook sees the call. Malformed wire input throws
 * (`methodToDaemonRequest` validates params as INVALID_ARGS) and never reaches the gates.
 */
async function admitRpcRequest(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  authHook: HttpAuthHook | null;
  expectedToken: string | undefined;
  instanceId: string;
  rpcRequest: JsonRpcRequest;
  /** The validated envelope's method, which the vocabulary recognizes. */
  method: string;
  params: Record<string, unknown>;
  lifetime: RpcRequestLifetime;
  /** A checked call's protocol refusal, answered once the caller passes the auth gates. */
  protocolRefusal: CheckedRpcProtocolRefusal | undefined;
  preauthSignal: AbortSignal;
}): Promise<RpcRequestAdmission> {
  const {
    req,
    res,
    authHook,
    expectedToken,
    instanceId,
    rpcRequest,
    method,
    lifetime,
    preauthSignal,
  } = params;
  const { protocolRefusal } = params;
  const wireRequest = methodToDaemonRequest(method, params.params, req.headers);
  // A command call naming no command is params the router cannot route.
  if (namesNoCommand(method, wireRequest)) {
    return {
      outcome: 'rejected',
      refusal: rpcRefusal(
        rpcRequest.id ?? null,
        INVALID_PARAMS,
        'Invalid params: command is required',
        400,
      ),
    };
  }
  // A call that will be refused never reserves its tracking id: only a call that can run registers.
  const daemonRequest = protocolRefusal
    ? withUnregisteredTrackingId(wireRequest, rpcRequest.id)
    : wireRequest;

  // Captured before the hook runs: what the caller claimed is an input to the trust
  // decision, never an identity.
  const clientDeclaredTenant = daemonRequest.meta?.tenantId ?? daemonRequest.flags?.tenant;

  const authResult = await runHttpAuthHook(authHook, {
    headers: req.headers,
    rpcRequest,
    daemonRequest,
    signal: AbortSignal.any([lifetime.signal, preauthSignal]),
  });
  if (!authResult.ok) {
    return {
      outcome: 'rejected',
      refusal: { response: authResult.response, statusCode: authResult.statusCode },
    };
  }
  const tenantTrust = resolveTrustedTenant({
    hookConfigured: authHook !== null,
    hookAttestedTenant: authResult.tenantId,
    clientDeclaredTenant,
  });
  if (!tenantTrust.trusted) {
    return refused(rpcRequest, -32001, tenantTrustRejectionError(), 401);
  }
  const tokenError = enforceDaemonToken(daemonRequest.token, expectedToken);
  if (tokenError) {
    return refused(rpcRequest, -32000, tokenError, 401);
  }
  if (protocolRefusal) {
    sendCheckedRpcProtocolRefusal(res, rpcRequest.id, protocolRefusal);
    return { outcome: 'answered' };
  }
  if (refuseStaleDaemonInstance(req, res, rpcRequest.id ?? null, instanceId)) {
    return { outcome: 'answered' };
  }

  return {
    outcome: 'admitted',
    daemonRequest: lifetime.admit(stampAdmittedIdentity(daemonRequest, tenantTrust, authHook, req)),
  };
}

/** Only a command call has to name a command; other methods carry their own params. */
function namesNoCommand(method: string, daemonRequest: DaemonRequest): boolean {
  return (
    isCommandRpcMethod(method) &&
    !(typeof daemonRequest.command === 'string' && daemonRequest.command.length > 0)
  );
}

/** Refuses the call; `error` answers as the envelope's `data`, carrying its code and hints. */
function refused(
  rpcRequest: JsonRpcRequest,
  code: number,
  error: NormalizedError,
  statusCode: number,
): RpcRequestAdmission {
  return {
    outcome: 'rejected',
    refusal: rpcRefusal(rpcRequest.id ?? null, code, error.message, statusCode, error),
  };
}

/**
 * Rewrites the identity and scope carriers an admitted request may not choose for
 * itself: the trusted tenant, the isolation attestation implies, and the surfaces the
 * remote HTTP surface withholds.
 */
function stampAdmittedIdentity(
  daemonRequest: DaemonRequest,
  tenantTrust: Extract<TenantTrustDecision, { trusted: true }>,
  authHook: HttpAuthHook | null,
  req: http.IncomingMessage,
): DaemonRequest {
  let admitted: DaemonRequest = {
    ...daemonRequest,
    internal: {
      ...daemonRequest.internal,
      principal: tenantTrust.attested ? 'attested' : tenantTrust.tenantId ? 'declared' : 'local',
    },
    meta: {
      ...daemonRequest.meta,
      tenantId: tenantTrust.tenantId,
      // Only an attested tenant forces isolation, and the client gets no say in it: a
      // client-named namespace is one another tenant can name too. The diagnostics route
      // reads the same distinction back out of `authorizeAuxiliaryHttpRequest`.
      sessionIsolation: tenantTrust.attested ? 'tenant' : daemonRequest.meta?.sessionIsolation,
    },
  };
  if (
    admitted.flags?.tenant !== undefined &&
    (tenantTrust.attested || typeof daemonRequest.meta?.tenantId === 'string')
  ) {
    admitted = { ...admitted, flags: { ...admitted.flags, tenant: tenantTrust.tenantId } };
  }
  // The trusted tenant routes the request. A tenant the caller declared is still a lease claim.
  admitted = withDisplacedLeaseClaims(admitted, {
    tenantId: [daemonRequest.meta?.tenantId, daemonRequest.flags?.tenant].filter(
      (declared) => declared !== tenantTrust.tenantId,
    ),
  });
  // Consumers reading the flag rather than the meta (`session-doctor-options.ts`) must not
  // see the isolation the meta just overrode.
  if (tenantTrust.attested && admitted.flags?.sessionIsolation !== undefined) {
    admitted = { ...admitted, flags: { ...admitted.flags, sessionIsolation: 'tenant' } };
  }
  return restrictRemoteHttpRequest(
    admitted,
    authHook !== null,
    req.headers[DAEMON_HTTP_NETWORK_ACCESS_HEADER],
  );
}

// How is an admitted request run, and how does its answer reach the client — as one JSON body,
// or as a stream that opens before the work finishes? `shouldStreamRequestProgress` decides
// which, and `http-rpc-envelope.ts` owns the framing either way. Running and answering stay one
// step because the lifetime is released the moment its answer is on the wire, in the same turn
// the handler resolves: writing an answer is never a disconnect, and the tracking id is free
// again before anything observing the socket gets a turn.

/**
 * Runs an admitted request and answers for it, ending its lifetime. A request that asked to
 * stream progress gets its headers before the handler starts, so events reach the client while
 * the work is still happening; any other request gets one JSON body whose HTTP status its
 * normalized error chooses. A handler that throws is answered here rather than re-thrown: once a
 * stream's headers are out, the envelope inside the stream is the only way left to report it.
 */
async function invokeAdmittedRpcRequest(params: {
  res: http.ServerResponse;
  rpcRequest: JsonRpcRequest;
  daemonRequest: DaemonRequest;
  handleRequest: DaemonInvokeFn;
  lifetime: RpcRequestLifetime;
}): Promise<void> {
  const { res, rpcRequest, daemonRequest, handleRequest, lifetime } = params;
  try {
    if (!shouldStreamRequestProgress(daemonRequest)) {
      const daemonResponse = await handleRequest(daemonRequest);
      lifetime.markHandlerCompleted();
      sendJson(res, rpcAnswerFor(rpcRequest, daemonResponse), plainAnswerStatus(daemonResponse));
      return;
    }

    res.statusCode = 200;
    res.setHeader('content-type', 'application/x-ndjson');
    const daemonResponse = await withRequestProgressSink(
      (event) => writeProgressEnvelope(res, event),
      async () => await handleRequest(daemonRequest),
    );
    lifetime.markHandlerCompleted();
    writeRpcResponseEnvelope(res, rpcAnswerFor(rpcRequest, daemonResponse));
  } catch (error) {
    lifetime.markHandlerCompleted();
    sendRpcRequestFailure(res, rpcRequest.id, normalizeError(error));
  } finally {
    lifetime.release();
  }
}

/**
 * Last-resort answer for a `/rpc` flow rejection: no call id is trusted, so the refusal carries
 * none. `reportFailure` is the daemon-level sink the server was constructed with — the one place
 * these events have a stderr and a log to reach — and it runs before the answer, because a sink is
 * the caller's code and a sink that cannot take the event must not cost the client its answer.
 */
function sendUnownedRpcRequestFailure(
  res: http.ServerResponse,
  reportFailure: ((failure: NormalizedError) => void) | undefined,
  error: unknown,
): void {
  const failure = normalizedRpcFlowFailure(error);
  try {
    if (reportFailure) reportFailure(failure);
  } catch {
    // A closed stderr throws on write. The answer below is the reason this branch exists.
  }
  if (res.writableEnded) return;
  sendRpcRequestFailure(res, null, failure);
}

/**
 * Normalizes a flow rejection for the last-resort answer. Both of the flow's own catches normalize
 * the reason *while evaluating* their answer, so a reason that cannot be read — a `details` getter
 * that throws reaches `redactDiagnosticData`'s property walk — throws again inside that catch and
 * lands here instead, still unreadable. Such a reason gets the same unknown-error failure
 * `normalizeError` gives nothing; the answer and the record must not depend on reading it.
 */
function normalizedRpcFlowFailure(error: unknown): NormalizedError {
  try {
    return normalizeError(error);
  } catch {
    return normalizeError(undefined);
  }
}

/**
 * Answers a call that failed before an answer could be written — malformed wire input the method
 * vocabulary refused, a handler that threw, or a flow that rejected outright. A status code goes
 * only to a call that has not started answering; a stream already opened answers with its envelope.
 */
function sendRpcRequestFailure(
  res: http.ServerResponse,
  requestId: JsonRpcRequest['id'],
  failure: NormalizedError,
): void {
  const response = createRpcError(
    requestId ?? null,
    jsonRpcCodeForNormalizedError(failure.code),
    failure.message,
    failure,
  );
  if (res.headersSent) {
    writeRpcResponseEnvelope(res, response);
    return;
  }
  sendJson(res, response, statusCodeForNormalizedError(failure));
}

function rpcAnswerFor(rpcRequest: JsonRpcRequest, daemonResponse: DaemonResponse): JsonRpcResponse {
  if (daemonResponse.ok) {
    const result = daemonResponse.data
      ? { ...daemonResponse, data: httpResponseData(daemonResponse.data) }
      : daemonResponse;
    return { jsonrpc: '2.0', id: rpcRequest.id ?? null, result };
  }
  return createRpcError(
    rpcRequest.id ?? null,
    -32000,
    daemonResponse.error.message,
    daemonResponse.error,
  );
}

function httpResponseData(data: DaemonResponseData): DaemonResponseData {
  if (!Array.isArray(data.results)) return screenshotWireData(data);
  return {
    ...data,
    results: data.results.map((step: unknown) => {
      if (!isRecord(step) || step.command !== 'screenshot' || !isRecord(step.data)) return step;
      return { ...step, data: screenshotWireData(step.data) };
    }),
  };
}

// A successful plain answer has no status to choose; 200 is `sendJson`'s own default.
function plainAnswerStatus(daemonResponse: DaemonResponse): number {
  return daemonResponse.ok ? 200 : statusCodeForNormalizedError(daemonResponse.error);
}
