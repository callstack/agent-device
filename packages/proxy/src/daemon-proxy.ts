import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import {
  createRpcPreauthSlots,
  timingSafeStringEqual,
  type RpcPreauthSlots,
  type RpcPreauthWindow,
} from '@agent-device/host-kit/transport';
import {
  buildDaemonHealthPayload,
  buildDaemonInstanceMismatchRpcResponse,
  DAEMON_HTTP_BASE_PATH,
  DAEMON_HTTP_INSTANCE_HEADER,
  DAEMON_HTTP_INSTANCE_MISMATCH_HEADER,
  DAEMON_HTTP_LEASE_HEADER,
  DAEMON_HTTP_UPSTREAM_INSTANCE_HEADER,
  DAEMON_HTTP_NETWORK_ACCESS_HEADER,
  DAEMON_HTTP_PUBLIC_NETWORK_ACCESS,
  DAEMON_HTTP_TENANT_HEADER,
  buildDaemonHttpAuthHeaders,
  buildDaemonHttpUrl,
  isTenantOwnedSessionName,
  normalizeTenantId,
  normalizeDaemonPublicOrigin,
  DAEMON_REQUEST_MAX_BYTES,
  DAEMON_RPC_PREAUTH_SLOTS,
  DAEMON_RPC_PREAUTH_TIMEOUT_MS,
  DAEMON_INSTANCE_REASONS,
  DAEMON_HTTP_CHECKED_RPC_CAPABILITY,
  DAEMON_HTTP_CHECKED_RPC_ROUTE,
  DAEMON_HTTP_RPC_PROTOCOL_HEADER,
  DAEMON_RPC_PROTOCOL_VERSION,
} from '@agent-device/contracts/daemon-http';
import {
  carriesUnbackedHostPathInstallSource,
  hostPathInstallSourceRefusedResponse,
} from './install-source-admission.ts';
import {
  createProxyUpstreamRebind,
  type ProxyUpstreamRebind,
  type ProxyUpstreamResolve,
  type ProxyUpstreamTarget,
} from './daemon-proxy-upstream-target.ts';

/**
 * Carries one request to the upstream daemon and resolves with its response. Without `upstreamFetch`
 * the proxy reaches the daemon over `node:http(s)` on artifact transfer routes and over the global
 * `fetch` on `/rpc`, health and diagnostics. Supply your own to reach the daemon over another
 * transport, such as a WebSocket tunnel. Abort the exchange when `request.signal` aborts.
 *
 * A custom transport owns its phase guarantees and must observe `request.signal` on every route.
 * It must also honor `request.redirect`: the checked RPC route sets `'error'`, so the transport must
 * never follow a redirect there. The proxy refuses a checked answer that is a redirect or that
 * reports `redirected`, but it cannot undo a resend the transport already made.
 * On transfer routes, the proxy bounds its own response and body waits, even if the transport
 * ignores cancellation. It cannot forcibly join work started by that transport.
 */
export type DaemonProxyUpstreamFetch = (request: Request) => Promise<Response>;

/** The client an `authenticate` call admitted. */
export type DaemonProxyAuthenticatedClient = {
  /** The tenant every request from this client acts as. */
  tenantId: string;
  /**
   * The credential headers an upload ticket gives this client, so its direct upload passes
   * `authenticate` again. Defaults to the client's own `authorization` and
   * `x-agent-device-token` request headers, when it sent them.
   */
  uploadHeaders?: Record<string, string>;
};

/**
 * Authenticates one client request and names the client it admits, or returns `null` to refuse
 * it. The request carries the client's headers and, for `/rpc`, its JSON body.
 */
export type DaemonProxyAuthenticate = (
  request: Request,
) => Promise<DaemonProxyAuthenticatedClient | null> | DaemonProxyAuthenticatedClient | null;

export type DaemonProxyOptions = {
  /**
   * Base URL of the upstream agent-device daemon HTTP server. Without `upstreamFetch`, use https,
   * or plain http to loopback: the proxy sends `upstreamToken` to it.
   */
  upstreamBaseUrl: string;
  /** Auth token of the upstream daemon. Never leaves the proxy. */
  upstreamToken: string;
  /** Fixed public HTTP(S) origin for upload tickets. */
  publicOrigin?: string;
  maxRpcBodyBytes?: number;
  /**
   * Independent cap on one upstream request, including its response body. Transfers also observe
   * their phase limits and 600-second aggregate. When unset, other requests use the client's
   * command envelope. The health probe keeps its separate five-second limit.
   */
  upstreamTimeoutMs?: number;
  /** Overrides the transport for every upstream route. See `DaemonProxyUpstreamFetch`. */
  upstreamFetch?: DaemonProxyUpstreamFetch;
  /**
   * #5640: re-resolves the forward target before the proxy forwards a request, and the proxy
   * rebinds endpoint and token together before it builds the forwarded request. The embedder's
   * managed-daemon rules — reuse, ownership, idle policy — live behind the resolver; the proxy
   * decides when it runs: once per forwarded request, shared by concurrent callers, and never on
   * `/health`, whose public probe starts nothing.
   */
  upstreamResolve?: ProxyUpstreamResolve;
} & (
  | {
      /** Token proxy clients must present as their daemon auth token. */
      clientToken: string;
      authenticate?: undefined;
    }
  | {
      clientToken?: undefined;
      /**
       * Replaces the `clientToken` check. Every forwarded request acts as the returned tenant,
       * with its sessions isolated from other tenants.
       */
      authenticate: DaemonProxyAuthenticate;
    }
);

export type DaemonProxy = {
  /** Identifies this proxy instance in its health payload, so clients notice a restart. */
  readonly instanceId: string;
  /**
   * Answers one client request. Without `publicOrigin`, the embedder must construct
   * `request.url` with the canonical client-facing origin. Forwarding headers do not select it.
   * Abort `request.signal` when the client goes away so in-flight daemon work is cancelled.
   * Keep `request` reachable until the response body ends, or its abort may not reach the daemon.
   * Resolves with an error response rather than rejecting.
   */
  handle(request: Request): Promise<Response>;
};

type NormalizedProxyOptions = {
  /** The forward target every route reads per request; rebinds through `upstreamResolve` (#5640). */
  upstream: ProxyUpstreamRebind | undefined;
  /** The target fixed at construction, read when there is no resolver. */
  fixedUpstream: ProxyUpstreamTarget;
  publicOrigin: string | undefined;
  clientToken: string | undefined;
  authenticate: DaemonProxyAuthenticate | undefined;
  maxRpcBodyBytes: number;
  upstreamTimeoutMs: number | undefined;
  upstreamAdmission: Promise<void> | undefined;
  upstreamFetch: DaemonProxyUpstreamFetch;
  upstreamTransport: (route: string, request: Request) => Promise<Response>;
};

/** The client a request was authenticated as; `tenantId` is set only by `authenticate`. */
type ProxyCaller = { tenantId?: string; uploadHeaders: Record<string, string> };

/** The client request headers an upload ticket repeats when `authenticate` names none. */
const DEFAULT_UPLOAD_CREDENTIAL_HEADERS = Object.keys(buildDaemonHttpAuthHeaders('client'));

const DEFAULT_MAX_RPC_BODY_BYTES = DAEMON_REQUEST_MAX_BYTES;
/** `/health` answers quickly or not at all; its probe never waits on `upstreamTimeoutMs`. */
const UPSTREAM_HEALTH_TIMEOUT_MS = 5_000;
const INSECURE_UPSTREAM_HINT = 'Use https, a loopback upstream, or your own upstreamFetch.';
const DAEMON_PROXY_PREFIX = `${DAEMON_HTTP_BASE_PATH}/`;
const FORWARDED_REQUEST_HEADERS = [
  'content-type',
  'content-range',
  'x-artifact-type',
  'x-artifact-filename',
  'x-artifact-hash',
  'x-artifact-hash-algorithm',
  DAEMON_HTTP_TENANT_HEADER,
  DAEMON_HTTP_LEASE_HEADER,
];
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'content-disposition',
  'x-request-id',
  DAEMON_HTTP_INSTANCE_MISMATCH_HEADER,
];
const FORWARDED_UPLOAD_CHUNK_RESPONSE_HEADERS = ['range', 'x-upload-offset'];
const FORWARDED_ARTIFACT_DOWNLOAD_RESPONSE_HEADERS = ['content-length'];

export function createDaemonProxy(options: DaemonProxyOptions): DaemonProxy {
  const normalized = normalizeProxyOptions(options);
  const instanceId = randomUUID();
  const acquirePreauth = createRpcPreauthSlots(
    DAEMON_RPC_PREAUTH_SLOTS,
    DAEMON_RPC_PREAUTH_TIMEOUT_MS,
  );
  return {
    instanceId,
    handle: async (request) => {
      try {
        return await handleProxyRequest(request, normalized, instanceId, acquirePreauth);
      } catch (error) {
        return proxyErrorResponse(error, request);
      }
    },
  };
}

export function createDaemonProxyServer(options: DaemonProxyOptions): http.Server {
  return http.createServer(createDaemonProxyRequestListener(createDaemonProxy(options)));
}

/** Serves a proxy from any `node:http` or `node:https` server. */
export function createDaemonProxyRequestListener(proxy: DaemonProxy): http.RequestListener {
  return (req, res) => {
    const proxyForResponse: DaemonProxy = {
      instanceId: proxy.instanceId,
      handle: (request) => proxy.handle(keepAliveWith(res, request)),
    };
    void import('./node-http.ts')
      .then(({ serveProxyRequest }) => serveProxyRequest(proxyForResponse, req, res))
      .catch((error: unknown) => {
        if (!res.destroyed) res.destroy(error instanceof Error ? error : undefined);
      });
  };
}

async function handleProxyRequest(
  request: Request,
  options: NormalizedProxyOptions,
  instanceId: string,
  acquirePreauth: RpcPreauthSlots,
): Promise<Response> {
  const route = resolveProxyRoute(request.url);
  if (request.method === 'GET' && route === '/health') {
    return await proxyHealthResponse(request, options, instanceId);
  }

  if (!isSupportedDaemonRoute(route, request.method)) {
    return new Response(new TextEncoder().encode('Not found'), { status: 404 });
  }

  if (!isRpcRoute(route)) return await handleDaemonRoute(request, route, options, instanceId);

  // A header token outranks a body token, so without `authenticate` it decides the call before
  // the proxy buffers any body. Any other caller must finish its body and its authentication
  // inside the pre-auth deadline.
  const headerAuthenticated =
    !options.authenticate && resolveRequestToken(request, undefined) !== '';
  if (headerAuthenticated && !isAuthorized(request, options.clientToken ?? '', undefined)) {
    return unauthorizedResponse(route, null);
  }
  const preauth = headerAuthenticated ? undefined : acquirePreauth(request.signal);
  if (preauth === null) return (await import('./rpc-ingress.ts')).preauthBusyResponse();
  return await handleRpcRoute(request, route, options, instanceId, preauth).finally(() =>
    preauth?.end(),
  );
}

async function handleRpcRoute(
  request: Request,
  route: string,
  options: NormalizedProxyOptions,
  instanceId: string,
  preauth: RpcPreauthWindow | undefined,
): Promise<Response> {
  const { readRequestText, refuseInvalidRpcEnvelope } = await import('./rpc-ingress.ts');
  let rpcBody: string;
  try {
    rpcBody = await readRequestText(
      request,
      options.maxRpcBodyBytes,
      'Proxy request body is too large.',
      preauth?.signal,
    );
  } catch (error) {
    if (preauth?.deadline.aborted) return unauthorizedResponse(route, null);
    return rpcErrorResponse(null, error);
  }
  // The checked route checks its envelope after authentication and the protocol: a caller on
  // another protocol is told so before the proxy reads what its own protocol defines.
  const envelopeRefusal =
    route === DAEMON_HTTP_CHECKED_RPC_ROUTE ? null : refuseInvalidRpcEnvelope(rpcBody);
  if (envelopeRefusal) return envelopeRefusal;
  try {
    return await handleDaemonRoute(request, route, options, instanceId, rpcBody, preauth);
  } catch (error) {
    return rpcErrorResponse(readJsonRpcId(rpcBody), error);
  }
}

async function handleDaemonRoute(
  request: Request,
  route: string,
  options: NormalizedProxyOptions,
  instanceId: string,
  rpcBody?: string,
  preauth?: RpcPreauthWindow,
): Promise<Response> {
  const caller = await authenticateCaller(request, options, rpcBody, preauth);
  preauth?.end();
  if (!caller) {
    return unauthorizedResponse(route, readJsonRpcId(rpcBody));
  }
  if (route === DAEMON_HTTP_CHECKED_RPC_ROUTE) {
    // Loaded only on the checked route: authentication, then the protocol, then the envelope.
    const { refuseCheckedRpcProtocol } = await import('./checked-rpc-admission.ts');
    const { refuseInvalidRpcEnvelope } = await import('./rpc-ingress.ts');
    const refusal =
      (await refuseCheckedRpcProtocol(request, readJsonRpcId(rpcBody))) ??
      refuseInvalidRpcEnvelope(rpcBody ?? '');
    if (refusal) return refusal;
  }
  if (caller.tenantId && !isRouteWithinTenant(route, caller.tenantId)) {
    return Response.json(
      { ok: false, error: 'Session is outside this tenant', code: 'UNAUTHORIZED' },
      { status: 401 },
    );
  }
  if (caller.tenantId && isRpcRoute(route) && !isTenantStampedRpcMethod(rpcBody)) {
    return tenantRpcMethodRefusedResponse(readJsonRpcId(rpcBody));
  }

  const staleInstance = refuseStaleProxyInstance(
    request,
    route,
    readJsonRpcId(rpcBody),
    instanceId,
  );
  if (staleInstance) return staleInstance;

  if (carriesUnbackedHostPathInstallSource(rpcBody)) {
    return hostPathInstallSourceRefusedResponse(readJsonRpcId(rpcBody));
  }

  return await forwardProxyRequest({ request, route, options, rpcBody, caller });
}

async function authenticateCaller(
  request: Request,
  options: NormalizedProxyOptions,
  rpcBody: string | undefined,
  preauth: RpcPreauthWindow | undefined,
): Promise<ProxyCaller | null> {
  if (!options.authenticate) {
    return isAuthorized(request, options.clientToken ?? '', rpcBody)
      ? { uploadHeaders: buildDaemonHttpAuthHeaders(options.clientToken) }
      : null;
  }
  // Loaded before the call: an await between the call and awaitWithSignal would leave a rejection unhandled.
  const { awaitWithSignal } = await import('@agent-device/kernel/await-with-signal');
  const authentication = options.authenticate(
    forwardedRequest(request, request.url, {
      method: request.method,
      headers: request.headers,
      signal: preauth?.signal ?? request.signal,
      ...(rpcBody !== undefined ? { body: rpcBody } : {}),
    }),
  );
  let result;
  try {
    result = await awaitWithSignal(Promise.resolve(authentication), preauth?.signal);
  } catch (error) {
    if (preauth?.deadline.aborted) return null;
    throw error;
  }
  if (!result) return null;
  const tenantId = normalizeTenantId(
    typeof result.tenantId === 'string' ? result.tenantId : undefined,
  );
  if (!tenantId) {
    throw new AppError('COMMAND_FAILED', 'Proxy authenticate returned an invalid tenantId', {
      hint: 'Return a tenantId of 1-128 letters, digits, ".", "_" or "-".',
    });
  }
  return { tenantId, uploadHeaders: result.uploadHeaders ?? defaultUploadHeaders(request) };
}

function defaultUploadHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of DEFAULT_UPLOAD_CREDENTIAL_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
}

/**
 * The daemon does not partition a tenant it did not attest itself, so the proxy confines the
 * diagnostics route to the sessions the daemon named beneath `<tenant>:`. Other routes pass.
 */
function isRouteWithinTenant(route: string, tenantId: string): boolean {
  if (!isRequestDiagnosticsRoute(route)) return true;
  try {
    return isTenantOwnedSessionName(tenantId, decodeURIComponent(route.split('/')[2] ?? ''));
  } catch {
    return false;
  }
}

/** The RPC methods whose every tenant field `stampRpcTenant` sets. */
const TENANT_STAMPED_RPC_METHODS = new Set([
  'agent_device.command',
  'agent-device.command',
  'agent_device.lease.allocate',
  'agent-device.lease.allocate',
  'agent_device.lease.heartbeat',
  'agent-device.lease.heartbeat',
  'agent_device.lease.release',
  'agent-device.lease.release',
]);

function isTenantStampedRpcMethod(rpcBody: string | undefined): boolean {
  const method = readJsonRpcMethod(rpcBody);
  return method !== undefined && TENANT_STAMPED_RPC_METHODS.has(method);
}

async function proxyHealthResponse(
  request: Request,
  options: NormalizedProxyOptions,
  instanceId: string,
): Promise<Response> {
  const [upstream, { readVersion }, { readHostCpuArch }] = await Promise.all([
    readUpstreamHealth(request, options),
    import('@agent-device/host-kit/version'),
    import('@agent-device/host-kit/process'),
  ]);
  return Response.json(
    buildDaemonHealthPayload('agent-device-proxy', readVersion(), {
      upstream,
      instanceId,
      hostArch: await readHostCpuArch(),
      capabilities: [DAEMON_HTTP_CHECKED_RPC_CAPABILITY],
    }),
  );
}

async function readUpstreamHealth(
  request: Request,
  options: NormalizedProxyOptions,
): Promise<unknown> {
  if (options.upstreamAdmission) await options.upstreamAdmission;
  // `/health` reads the target a forward last bound; it never re-resolves, so a public probe
  // starts nothing.
  const target = fixedUpstreamTarget(options);
  try {
    const response = await options.upstreamFetch(
      forwardedRequest(request, buildDaemonHttpUrl(target.baseUrl, 'health'), {
        method: 'GET',
        headers: buildUpstreamHeaders(new Headers(), target.token, '/health'),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(UPSTREAM_HEALTH_TIMEOUT_MS)]),
      }),
    );
    const text = await response.text();
    try {
      return text ? JSON.parse(text) : { ok: response.ok, status: response.status };
    } catch {
      return { ok: response.ok, status: response.status };
    }
  } catch {
    return { ok: false, status: 502 };
  }
}

async function forwardProxyRequest(params: {
  request: Request;
  route: string;
  options: NormalizedProxyOptions;
  rpcBody?: string;
  caller: ProxyCaller;
}): Promise<Response> {
  const { request, route, options, rpcBody, caller } = params;
  if (options.upstreamAdmission) await options.upstreamAdmission;
  // #5640: the target is resolved BEFORE the forwarded request is built, so the first legitimate
  // request after an idle exit reaches the replacement daemon itself — no replay, no second
  // command. The resolution failed, the resolve error answers and nothing was forwarded.
  const target = options.upstream
    ? await options.upstream.resolve()
    : fixedUpstreamTarget(options);
  const body = resolveUpstreamBody(request, route, rpcBody, target.token, caller.tenantId);
  const checked = route === DAEMON_HTTP_CHECKED_RPC_ROUTE;
  const upstreamResponse = await options.upstreamTransport(
    route,
    forwardedRequest(request, buildUpstreamUrl(target.baseUrl, route, request.url), {
      method: request.method,
      headers: buildUpstreamHeaders(request.headers, target.token, route, caller.tenantId),
      signal: upstreamSignal(request, options),
      // A redirect would resend the call with the daemon token, possibly to unchecked `/rpc`.
      ...(checked ? { redirect: 'error' as const } : {}),
      ...(body ? { body, duplex: 'half' as const } : {}),
    }),
  );
  if (checked) {
    const { localCheckedRpcRefusal } = await import('./checked-rpc-admission.ts');
    const refusal = await localCheckedRpcRefusal(upstreamResponse, request, readJsonRpcId(rpcBody));
    if (refusal) return refusal;
  }

  const headers = copyProxyResponseHeaders(upstreamResponse, request, route);
  if (isUploadPreflightRoute(route)) {
    return await rewrittenUploadPreflightResponse({
      request,
      upstreamResponse,
      headers,
      uploadHeaders: caller.uploadHeaders,
      publicOrigin: options.publicOrigin,
    });
  }
  return new Response(upstreamResponse.body, { status: upstreamResponse.status, headers });
}

const keptRequests = new WeakMap<object, Request[]>();

/**
 * Keeps `request` reachable for as long as `owner` is. Undici's `Request` follows its init signal
 * only while the request itself is reachable, so one handed on and dropped stops seeing aborts after
 * a garbage collection. Holding it from that signal would keep it forever: Undici keeps the signal
 * reachable for as long as the request is.
 */
function keepAliveWith(owner: object, request: Request): Request {
  const kept = keptRequests.get(owner);
  if (kept) kept.push(request);
  else keptRequests.set(owner, [request]);
  return request;
}

/** Builds a request for `owner` to send on, kept reachable for as long as `owner` is. */
function forwardedRequest(owner: Request, url: string | URL, init: RequestInit): Request {
  return keepAliveWith(owner, new Request(url, init));
}

function upstreamSignal(request: Request, options: NormalizedProxyOptions): AbortSignal {
  if (options.upstreamTimeoutMs === undefined) return request.signal;
  return AbortSignal.any([request.signal, AbortSignal.timeout(options.upstreamTimeoutMs)]);
}

function copyProxyResponseHeaders(
  upstreamResponse: Response,
  request: Request,
  route: string,
): Headers {
  const headers = new Headers();
  for (const name of [...FORWARDED_RESPONSE_HEADERS, ...routeResponseHeaders(route)]) {
    const value = upstreamResponse.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has('x-request-id')) headers.set('x-request-id', resolveRequestId(request));
  return headers;
}

/** `content-length` stays off the preflight route because the proxy rewrites that body. */
function routeResponseHeaders(route: string): readonly string[] {
  if (route.startsWith('/upload/direct/')) return FORWARDED_UPLOAD_CHUNK_RESPONSE_HEADERS;
  if (route.startsWith('/artifacts/')) return FORWARDED_ARTIFACT_DOWNLOAD_RESPONSE_HEADERS;
  return [];
}

async function rewrittenUploadPreflightResponse(params: {
  request: Request;
  upstreamResponse: Response;
  headers: Headers;
  uploadHeaders: Record<string, string>;
  publicOrigin: string | undefined;
}): Promise<Response> {
  const { request, upstreamResponse, headers, uploadHeaders, publicOrigin } = params;
  const text = await upstreamResponse.text();
  headers.set('content-type', upstreamResponse.headers.get('content-type') ?? 'application/json');
  return new Response(
    rewriteUploadPreflightResponse(text, request, uploadHeaders, publicOrigin, upstreamResponse.ok),
    {
      status: upstreamResponse.status,
      headers,
    },
  );
}

function rewriteUploadPreflightResponse(
  body: string,
  request: Request,
  uploadHeaders: Record<string, string>,
  publicOrigin: string | undefined,
  expectTicket: boolean,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    if (!expectTicket) return body;
    throw new Error('Invalid upstream upload ticket');
  }

  if (!expectTicket && (!parsed || typeof parsed !== 'object' || !('upload' in parsed)))
    return body;
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid upstream upload ticket');
  const record = parsed as { uploadId?: unknown; upload?: { url?: unknown; headers?: unknown } };
  if (
    typeof record.uploadId !== 'string' ||
    !record.uploadId ||
    record.uploadId.trim() !== record.uploadId ||
    record.uploadId.includes('/') ||
    !record.upload ||
    typeof record.upload !== 'object'
  )
    throw new Error('Invalid upstream upload ticket');

  const rewrittenUrl =
    typeof record.upload.url === 'string'
      ? rewriteUploadDirectUrl(record.upload.url, record.uploadId, request, publicOrigin)
      : null;
  if (!rewrittenUrl) throw new Error('Invalid upstream upload ticket');
  return JSON.stringify({
    ...(parsed as Record<string, unknown>),
    upload: {
      ...record.upload,
      url: rewrittenUrl,
      headers: {
        ...upstreamTicketContentType(record.upload.headers),
        ...uploadHeaders,
      },
    },
  });
}

/** The only upstream ticket header a client ticket repeats; daemon credentials never pass. */
function upstreamTicketContentType(headers: unknown): Record<string, string> {
  if (!headers || typeof headers !== 'object') return {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'content-type' && typeof value === 'string') {
      return { 'content-type': value };
    }
  }
  return {};
}

function rewriteUploadDirectUrl(
  upstreamUrl: string,
  uploadId: string,
  request: Request,
  publicOrigin: string | undefined,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(upstreamUrl);
  } catch {
    return null;
  }

  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    parsed.pathname !== `/upload/direct/${uploadId}`
  ) {
    return null;
  }

  const requestUrl = new URL(request.url);
  const uploadIndex = requestUrl.pathname.lastIndexOf('/upload/preflight');
  const uploadPrefix = uploadIndex >= 0 ? requestUrl.pathname.slice(0, uploadIndex) : '';
  const rewritten = new URL(publicOrigin ?? requestUrl.origin);
  rewritten.pathname = `${uploadPrefix}${parsed.pathname}`;
  rewritten.search = parsed.search;
  return rewritten.toString();
}

function normalizeProxyOptions(options: DaemonProxyOptions): NormalizedProxyOptions {
  const upstreamBaseUrl = normalizeBaseUrl(options.upstreamBaseUrl, 'upstreamBaseUrl');
  const upstreamToken = normalizeToken(options.upstreamToken, 'upstreamToken');
  const clientToken = options.authenticate
    ? undefined
    : normalizeToken(options.clientToken ?? '', 'clientToken');
  const customUpstreamFetch = options.upstreamFetch;
  // Judge the default upstream once. Wait for the verdict before building any upstream request.
  const upstreamAdmission = customUpstreamFetch
    ? undefined
    : import('@agent-device/host-kit/credential-admission').then((module) =>
        // No environment overrides the rule here: an embedder that needs another route owns it.
        module.admitCredentialDestination(upstreamBaseUrl, {}, INSECURE_UPSTREAM_HINT),
      );
  // A refusal reaches every request that waits for the verdict.
  upstreamAdmission?.catch(() => {});
  const upstreamFetch = customUpstreamFetch ?? ((request: Request) => fetch(request));
  // #5640: with a resolver, every forward target reads what the last resolution bound, never the
  // URL captured here; without one, the target is fixed at construction.
  const upstream = options.upstreamResolve
    ? createProxyUpstreamRebind({ baseUrl: upstreamBaseUrl, token: upstreamToken }, options.upstreamResolve)
    : undefined;
  return {
    upstream,
    fixedUpstream: { baseUrl: upstreamBaseUrl, token: upstreamToken },
    publicOrigin:
      options.publicOrigin === undefined
        ? undefined
        : normalizeDaemonPublicOrigin(options.publicOrigin),
    clientToken,
    authenticate: options.authenticate,
    maxRpcBodyBytes: options.maxRpcBodyBytes ?? DEFAULT_MAX_RPC_BODY_BYTES,
    upstreamTimeoutMs: options.upstreamTimeoutMs,
    upstreamAdmission,
    upstreamFetch,
    upstreamTransport: async (route, request) => {
      if (!isTransferRoute(route, request.method)) return upstreamFetch(request);
      const { createNodeTransferFetch, settleUpstreamFetch } =
        await import('./transfer-transport.ts');
      if (customUpstreamFetch) {
        return settleUpstreamFetch(
          (forwarded) => customUpstreamFetch(keepAliveWith(request, forwarded)),
          request,
        );
      }
      return createNodeTransferFetch()(request);
    },
  };
}

/** The forward target of a proxy built without a resolver: fixed at construction. */
function fixedUpstreamTarget(options: NormalizedProxyOptions): ProxyUpstreamTarget {
  return options.fixedUpstream;
}

function normalizeBaseUrl(value: string, label: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('unsupported protocol');
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch (error) {
    throw new AppError('INVALID_ARGS', `Invalid ${label}`, { [label]: value }, error);
  }
}

function normalizeToken(value: string, label: string): string {
  const token = value.trim();
  if (!token) {
    throw new AppError('INVALID_ARGS', `Proxy ${label} is required.`);
  }
  return token;
}

function resolveProxyRoute(requestUrl: string): string {
  const pathname = new URL(requestUrl).pathname;
  if (pathname === DAEMON_HTTP_BASE_PATH) return '/';
  if (pathname.startsWith(DAEMON_PROXY_PREFIX)) {
    return `/${pathname.slice(DAEMON_PROXY_PREFIX.length)}`;
  }
  return pathname;
}

/** `/rpc` and the checked route share one admission: auth, tenant rules, credentials, stamping. */
function isRpcRoute(route: string): boolean {
  return route === '/rpc' || route === DAEMON_HTTP_CHECKED_RPC_ROUTE;
}

function isSupportedDaemonRoute(route: string, method: string): boolean {
  if (isRpcRoute(route)) return method === 'POST';
  if (isTransferRoute(route, method)) return true;
  if (isRequestDiagnosticsRoute(route)) return method === 'GET';
  return false;
}

/**
 * `GET /sessions/<session>/requests/<requestId>/diagnostics` (#1801): the record a failed
 * command names. A remote client localizes its `logPath` from it, so a client behind the
 * proxy keeps exactly the failure envelope a client on the daemon host gets.
 */
function isRequestDiagnosticsRoute(route: string): boolean {
  const segments = route.split('/');
  return (
    segments.length === 6 &&
    segments[1] === 'sessions' &&
    segments[3] === 'requests' &&
    segments[5] === 'diagnostics' &&
    segments[2] !== '' &&
    segments[4] !== ''
  );
}

function isTransferRoute(route: string, method: string): boolean {
  return (
    isSupportedUploadRoute(route, method) ||
    (method === 'GET' && (route === '/artifacts' || route.startsWith('/artifacts/')))
  );
}

function isSupportedUploadRoute(route: string, method: string): boolean {
  if (route === '/upload') return method === 'POST';
  if (isUploadPreflightRoute(route)) return method === 'POST';
  if (route === '/upload/finalize') return method === 'POST';
  if (route.startsWith('/upload/direct/')) return method === 'PUT';
  return false;
}

function isUploadPreflightRoute(route: string): boolean {
  return route === '/upload/preflight';
}

function buildUpstreamUrl(upstreamBaseUrl: string, route: string, requestUrl: string): URL {
  const upstreamUrl = new URL(buildDaemonHttpUrl(upstreamBaseUrl, route));
  upstreamUrl.search = new URL(requestUrl).search;
  return upstreamUrl;
}

function buildUpstreamInstancePreconditionHeaders(requestHeaders: Headers): Record<string, string> {
  const expectedUpstreamInstance = requestHeaders.get(DAEMON_HTTP_UPSTREAM_INSTANCE_HEADER);
  return expectedUpstreamInstance !== null
    ? { [DAEMON_HTTP_INSTANCE_HEADER]: expectedUpstreamInstance }
    : {};
}

function buildUpstreamHeaders(
  requestHeaders: Headers,
  upstreamToken: string,
  route: string,
  tenantId?: string,
): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = requestHeaders.get(name);
    if (value?.trim()) headers.set(name, value);
  }
  if (tenantId) headers.set(DAEMON_HTTP_TENANT_HEADER, tenantId);
  if (isRpcRoute(route) && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  if (route === DAEMON_HTTP_CHECKED_RPC_ROUTE) {
    // The proxy admitted only its own protocol, so the daemon behind it checks that one again.
    headers.set(DAEMON_HTTP_RPC_PROTOCOL_HEADER, String(DAEMON_RPC_PROTOCOL_VERSION));
  }
  if (isRpcRoute(route)) {
    headers.set(DAEMON_HTTP_NETWORK_ACCESS_HEADER, DAEMON_HTTP_PUBLIC_NETWORK_ACCESS);
    for (const [name, value] of Object.entries(
      buildUpstreamInstancePreconditionHeaders(requestHeaders),
    )) {
      headers.set(name, value);
    }
  }
  for (const [name, value] of Object.entries(buildDaemonHttpAuthHeaders(upstreamToken))) {
    headers.set(name, value);
  }
  return headers;
}

function resolveUpstreamBody(
  request: Request,
  route: string,
  rpcBody: string | undefined,
  upstreamToken: string,
  tenantId: string | undefined,
): BodyInit | null {
  if (request.method === 'GET' || request.method === 'HEAD') return null;
  if (isRpcRoute(route)) return rewriteRpcParams(rpcBody ?? '', upstreamToken, tenantId);
  return request.body;
}

function isAuthorized(request: Request, expectedToken: string, rpcBody: string | undefined) {
  const requestToken = resolveRequestToken(request, rpcBody);
  return requestToken.length > 0 && timingSafeStringEqual(requestToken, expectedToken);
}

function resolveRequestToken(request: Request, rpcBody: string | undefined): string {
  const authHeader = request.headers.get('authorization') ?? '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice('bearer '.length);
  }
  const tokenHeader = request.headers.get('x-agent-device-token');
  if (tokenHeader !== null) return tokenHeader;
  if (rpcBody) {
    const bodyToken = readJsonRpcToken(rpcBody);
    if (bodyToken) return bodyToken;
  }
  return '';
}

function rewriteRpcParams(body: string, upstreamToken: string, tenantId?: string): string {
  const parsed = JSON.parse(body) as { params?: Record<string, unknown> };
  parsed.params = {
    ...(parsed.params ?? {}),
    token: upstreamToken,
  };
  if (tenantId) stampRpcTenant(parsed.params, tenantId);
  return JSON.stringify(parsed);
}

/**
 * Sets the tenant everywhere the daemon reads it — `meta` for commands, `tenantId` for lease
 * calls — with tenant session isolation, overwriting whatever the client sent.
 */
function stampRpcTenant(params: Record<string, unknown>, tenantId: string): void {
  params.tenantId = tenantId;
  params.meta = { ...asRecord(params.meta), tenantId, sessionIsolation: 'tenant' };
  const flags = asRecord(params.flags);
  if (flags.tenant !== undefined) flags.tenant = tenantId;
  if (flags.sessionIsolation !== undefined) flags.sessionIsolation = 'tenant';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readJsonRpcToken(body: string): string {
  try {
    const parsed = JSON.parse(body) as { params?: { token?: unknown } };
    return typeof parsed.params?.token === 'string' ? parsed.params.token : '';
  } catch {
    return '';
  }
}

function readJsonRpcMethod(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const { method } = JSON.parse(body) as { method?: unknown };
    return typeof method === 'string' ? method : undefined;
  } catch {
    return undefined;
  }
}

function readJsonRpcId(body: string | undefined): unknown {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as { id?: unknown };
    return parsed.id ?? null;
  } catch {
    return null;
  }
}

function resolveRequestId(request: Request): string {
  const header = request.headers.get('x-request-id');
  if (header?.trim()) return header.trim().slice(0, 128);
  return randomUUID();
}

function refuseStaleProxyInstance(
  request: Request,
  route: string,
  rpcId: unknown,
  instanceId: string,
): Response | null {
  if (!isRpcRoute(route)) return null;
  const expectedInstanceId = request.headers.get(DAEMON_HTTP_INSTANCE_HEADER);
  if (expectedInstanceId === null || expectedInstanceId === instanceId) return null;
  return sendInstanceMismatch(rpcId);
}

function sendInstanceMismatch(rpcId: unknown): Response {
  return Response.json(
    buildDaemonInstanceMismatchRpcResponse(
      rpcId,
      'Proxy instance changed',
      normalizeError(
        new AppError('COMMAND_FAILED', 'Proxy instance changed', {
          reason: DAEMON_INSTANCE_REASONS.instanceMismatch.reason,
        }),
      ),
    ),
    { status: 409, headers: { [DAEMON_HTTP_INSTANCE_MISMATCH_HEADER]: 'true' } },
  );
}

function unauthorizedResponse(route: string, rpcId: unknown): Response {
  if (isRpcRoute(route)) {
    return Response.json(
      {
        jsonrpc: '2.0',
        id: rpcId,
        error: {
          code: -32001,
          message: 'Invalid proxy token',
          data: normalizeError(new AppError('UNAUTHORIZED', 'Invalid proxy token')),
        },
      },
      { status: 401 },
    );
  }
  return Response.json(
    { ok: false, error: 'Invalid proxy token', code: 'UNAUTHORIZED' },
    { status: 401 },
  );
}

function tenantRpcMethodRefusedResponse(rpcId: unknown): Response {
  const error = new AppError(
    'UNAUTHORIZED',
    'This RPC method cannot act as an authenticated tenant through the proxy',
    { hint: 'Use agent_device.command or the agent_device.lease methods.' },
  );
  return Response.json(
    {
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32001, message: error.message, data: normalizeError(error) },
    },
    { status: 401 },
  );
}

/** An `/rpc` failure in the JSON-RPC envelope the client reads its error code and message from. */
function rpcErrorResponse(rpcId: unknown, error: unknown): Response {
  const normalized = publicProxyError(error);
  const invalidArgs = normalized.code === 'INVALID_ARGS';
  return Response.json(
    {
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: invalidArgs ? -32602 : -32000, message: normalized.message, data: normalized },
    },
    { status: invalidArgs ? 400 : 500 },
  );
}

async function proxyErrorResponse(error: unknown, request: Request): Promise<Response> {
  const details = isTransferRoute(resolveProxyRoute(request.url), request.method)
    ? (await import('./transfer-transport.ts')).transferWireDetails(error)
    : {};
  const normalized = publicProxyError(error);
  return Response.json(
    {
      ok: false,
      error: normalized.message,
      code: normalized.code,
      ...(normalized.details?.reason === 'insecure_credential_transport'
        ? { details: { reason: normalized.details.reason }, hint: normalized.hint }
        : {}),
      ...details,
    },
    { status: normalized.code === 'INVALID_ARGS' ? 400 : 500 },
  );
}

function publicProxyError(error: unknown): ReturnType<typeof normalizeError> {
  const normalized = normalizeError(error);
  if (normalized.details?.reason !== 'insecure_credential_transport') return normalized;
  return {
    code: normalized.code,
    message: 'Refusing insecure credential transport.',
    details: { reason: 'insecure_credential_transport' },
    hint: INSECURE_UPSTREAM_HINT,
  };
}
