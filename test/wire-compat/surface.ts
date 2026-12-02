/**
 * The daemon RPC wire surface, grouped by the ADR 0006 rule each group serves
 * (#1432).
 *
 * ADR 0006 says exactly when `DAEMON_RPC_PROTOCOL_VERSION` must be bumped, and
 * until this manifest existed nothing checked that it was. The runtime guard
 * (`readRemoteDaemonHealth`) refuses a mismatched peer — but only when someone
 * remembered to bump the constant, so a wire change that skipped the bump left
 * both sides advertising the same protocol while parsing different payloads.
 *
 * The grouping is not decoration: each group quotes the ADR bullet it covers,
 * so a reader can check the manifest against the decision rather than against
 * someone's summary of it. `uncovered` is the honest half — where a bullet is
 * only partly digestible, the group says which part is reviewer-owned and why,
 * instead of implying coverage the digests do not provide.
 *
 * Review P1 (2026-08-10) corrected a real overclaim here: the first version
 * quoted all four bullets but digested only the payload TYPES, leaving the
 * producer and consumer seams — method sets, response serialization, auth
 * projection, upload ticket/308 framing, artifact framing, and the client's
 * own parsers — able to break a skewed peer without moving a listed digest.
 * Both sides of every boundary are now listed, and what remains outside is
 * named in `uncovered` rather than implied to be covered.
 */

export type WireDeclarationRef = {
  /** Repo-relative source file. */
  file: string;
  /** Top-level declaration name, exported or not. */
  name: string;
};

export type WireSurfaceGroup = {
  /** The ADR 0006 "bump it for" bullet this group covers, quoted. */
  adrBullet: string;
  declarations: readonly WireDeclarationRef[];
  /** Part of the bullet the digests deliberately do not cover, and why. */
  uncovered?: string;
};

const KERNEL_CONTRACTS = 'packages/kernel/src/contracts.ts';
const KERNEL_ERRORS = 'packages/kernel/src/errors.ts';
const KERNEL_DEVICE = 'packages/kernel/src/device.ts';
const REQUEST_PROGRESS = 'packages/contracts/src/request-progress.ts';
const DAEMON_HTTP = 'packages/contracts/src/daemon-http.ts';
const HTTP_ERRORS = 'packages/daemon/src/server/http-errors.ts';
const HTTP_SERVER = 'packages/daemon/src/server/http/http-server.ts';
const HTTP_RPC_ENVELOPE = 'packages/daemon/src/server/http/http-rpc-envelope.ts';
const HTTP_RPC_METHODS = 'packages/daemon/src/server/http/http-rpc-methods.ts';
const HTTP_AUTHORIZATION = 'packages/daemon/src/server/http/http-authorization.ts';
const HTTP_INSTANCE_PRECONDITION = 'packages/daemon/src/server/http/http-instance-precondition.ts';
const HTTP_CHECKED_RPC = 'packages/daemon/src/server/http/http-checked-rpc.ts';
const UPLOAD_HTTP = 'packages/daemon/src/server/upload-http.ts';
const ARTIFACT_HTTP = 'packages/daemon/src/server/downloadable-artifact-http.ts';
const REQUEST_DIAGNOSTICS_HTTP = 'packages/daemon/src/server/request-diagnostics-http.ts';
const SESSION_TENANT_SCOPE = 'packages/daemon/src/core/session-tenant-scope.ts';
const HTTP_REQUEST_TARGET = 'packages/daemon/src/server/http-request-target.ts';
const REMOTE_REQUEST_DIAGNOSTICS = 'packages/remote/src/remote-request-diagnostics.ts';
const PROGRESS_PROTOCOL = 'packages/daemon-contracts/src/request-progress-protocol.ts';
const CLIENT_RPC = 'packages/daemon-client/src/daemon-client-rpc.ts';
const CLIENT_PROGRESS = 'packages/daemon-client/src/daemon-client-progress.ts';
const CLIENT_TRANSPORT = 'packages/daemon-client/src/daemon-client-transport.ts';
const CLIENT_CHECKED_RPC = 'packages/daemon-client/src/daemon-client-checked-rpc.ts';
const DAEMON_PROXY = 'packages/proxy/src/daemon-proxy.ts';
const PROXY_CHECKED_RPC = 'packages/proxy/src/checked-rpc-admission.ts';
const UPLOAD_CLIENT = 'packages/remote/src/upload-client.ts';
const REMOTE_ARTIFACTS = 'packages/remote/src/daemon-artifacts.ts';
const ARTIFACT_DOWNLOAD = 'packages/remote/src/artifact-download.ts';
const UPLOAD_STREAM = 'packages/remote/src/upload-stream.ts';

function from(file: string, ...names: string[]): WireDeclarationRef[] {
  return names.map((name) => ({ file, name }));
}

export const WIRE_SURFACE: readonly WireSurfaceGroup[] = [
  {
    adrBullet: 'HTTP route requirements for /health, /rpc, /upload, or /artifacts/*.',
    declarations: [
      ...from(
        DAEMON_HTTP,
        'DAEMON_HTTP_BASE_PATH',
        'DAEMON_HTTP_INSTANCE_HEADER',
        'DAEMON_HTTP_INSTANCE_MISMATCH_HEADER',
        'DAEMON_HTTP_UPSTREAM_INSTANCE_HEADER',
        'buildDaemonHttpUrl',
        'buildDaemonHttpBaseUrl',
        'resolveHttpRequestBaseUrl',
        'nodeHttpRequestUrl',
        'normalizeDaemonPublicOrigin',
        'containsInvalidHttpUrlCharacter',
      ),
      ...from(
        DAEMON_HTTP,
        'DaemonHealthPayload',
        'buildDaemonHealthPayload',
        'buildDaemonInstanceMismatchRpcResponse',
      ),
      ...from(HTTP_INSTANCE_PRECONDITION, 'refuseStaleDaemonInstance'),
      // The checked RPC route (ADR 0006): the server refuses protocol skew before dispatch, with a
      // typed refusal header the client reads in place of a `/health` probe.
      ...from(
        DAEMON_HTTP,
        'DAEMON_HTTP_CHECKED_RPC_ROUTE',
        'DAEMON_HTTP_CHECKED_RPC_CAPABILITY',
        'DAEMON_HTTP_RPC_PROTOCOL_HEADER',
        'DAEMON_HTTP_REFUSAL_HEADER',
        'DAEMON_HTTP_REFUSALS',
        'CheckedRpcProtocolRefusal',
        'checkedRpcProtocolRefusal',
        'checkedRpcRefusalId',
        'CheckedRpcRefusalSide',
        'readCheckedRpcRefusalSide',
        'buildCheckedRpcProtocolRefusal',
      ),
      ...from(
        HTTP_CHECKED_RPC,
        'readCheckedRpcProtocolRefusal',
        'refuseCheckedRpcCredential',
        'withUnregisteredTrackingId',
        'sendCheckedRpcProtocolRefusal',
        'readFrameParams',
      ),
      ...from(HTTP_SERVER, 'DAEMON_HTTP_CAPABILITIES'),
      ...from(DAEMON_PROXY, 'isRpcRoute'),
      ...from(
        PROXY_CHECKED_RPC,
        'refuseCheckedRpcProtocol',
        'localCheckedRpcRefusal',
        'refusalResponse',
        'localRequestId',
        'readUpstreamRefusalDetails',
        'UPSTREAM_REFUSAL_MAX_BYTES',
      ),
      // Consumer side of the checked route: which answers the client reads as a refusal, and the
      // refusal metadata it validates before it names who must upgrade.
      ...from(
        CLIENT_CHECKED_RPC,
        'isCheckedRpcOutcomeResponse',
        'CheckedRpcOutcome',
        'ReadHealthLink',
        'readCheckedRpcOutcome',
        'checkedRpcRefusalError',
        'protocolMismatchError',
        'readRefusalDetails',
        'isJsonRpcAnswer',
      ),
      ...from(
        DAEMON_PROXY,
        'refuseStaleProxyInstance',
        'sendInstanceMismatch',
        'buildUpstreamInstancePreconditionHeaders',
      ),
      ...from(
        CLIENT_TRANSPORT,
        'buildRemoteInstancePreconditionHeaders',
        'isRemoteInstanceMismatchResponse',
        'isRemoteInstanceMismatch',
      ),
      // A shrunk body limit rejects payloads a released client still sends, so
      // it is a route requirement rather than an implementation detail.
      ...from(HTTP_SERVER, 'MAX_HTTP_RPC_BODY_BYTES'),
      ...from(DAEMON_HTTP, 'DAEMON_REQUEST_MAX_BYTES'),
      ...from(
        UPLOAD_HTTP,
        'DIRECT_UPLOAD_PATH_PREFIX',
        'UploadHttpRoute',
        'resolveUploadHttpRoute',
        'handleUpload',
        'handleUploadPreflight',
        // Carries the 308 resumable-upload framing (status, headers).
        'handleResumableUpload',
        'handleUploadFinalize',
      ),
      ...from(
        DAEMON_PROXY,
        'rewrittenUploadPreflightResponse',
        'rewriteUploadDirectUrl',
        'rewriteUploadPreflightResponse',
      ),
      ...from(
        ARTIFACT_HTTP,
        'DownloadableArtifactHttpRoute',
        'resolveDownloadableArtifactHttpRoute',
        'readArtifactId',
        'readRequestPathname',
      ),
      // Shared by every auxiliary route: how one segment of a request target
      // becomes the id a route matches on.
      ...from(HTTP_REQUEST_TARGET, 'decodeUriSegment'),
      // `/sessions/<session>/requests/<requestId>/diagnostics` (#1801): the
      // route a remote caller fetches a failed request's record by. The
      // resolver owns the path shape and the segment vocabulary; the client's
      // URL builder below is its counterpart.
      ...from(REQUEST_DIAGNOSTICS_HTTP, 'resolveRequestDiagnosticsHttpRoute'),
      ...from(REMOTE_REQUEST_DIAGNOSTICS, 'buildRemoteRequestDiagnosticsUrl'),
      ...from(
        'packages/daemon-contracts/src/daemon-resolution.ts',
        'DAEMON_CAPABILITIES',
        'DaemonCapability',
        'readDaemonCapabilities',
      ),
      // Consumer side of /health: the client reads this payload and refuses a
      // mismatched peer from it, so a narrowed reader defeats the very check
      // ADR 0006 built. `readRemoteDaemonHealth` is where the comparison lives.
      ...from(
        CLIENT_TRANSPORT,
        'RemoteDaemonHealth',
        'RemoteDaemonHealthLink',
        'readHealthPayload',
        'readHealthLink',
        'HEALTH_SERVICES',
        'isHealthService',
        'HEALTH_VERSION',
        'HEALTH_VERSION_MAX_LENGTH',
        'readHealthVersion',
        'readDaemonHttpHealth',
        'readRemoteDaemonHealth',
      ),
    ],
    // What is left is `createDaemonHttpServer`, a 200+ line dispatcher whose
    // body churns for reasons that are not protocol changes. Everything it
    // dispatches WITH — method sets, envelope, error framing, auth projection,
    // request projections — is digested individually above and below, so the
    // uncovered remainder is the wiring plus the two path literals it compares
    // (`/health`, `/rpc`). Those stay reviewer-owned because their failure mode
    // is the loud one: a moved route answers 404 at connect time, before any
    // payload is exchanged. Everything digested here can misparse silently
    // instead, which is what the gate exists to prevent.
    uncovered:
      'createDaemonHttpServer dispatch wiring, and the /health and /rpc path literals inside it: ' +
      'a moved route 404s at connect time rather than misparsing, so it stays reviewer-owned. ' +
      'The daemon selection of configured publicOrigin versus validated ingress origin also ' +
      'stays reviewer-owned; the origin constructors and proxy ticket rewrite are digested.',
  },
  {
    adrBullet: 'Authentication semantics required to authorize RPC, upload, or artifact requests.',
    declarations: [
      ...from(
        DAEMON_HTTP,
        'buildDaemonHttpAuthHeaders',
        'DAEMON_HTTP_TENANT_HEADER',
        'buildDaemonHttpTenantHeaders',
        'DAEMON_HTTP_RUN_HEADER',
        'DAEMON_HTTP_UPLOAD_SESSION_HEADER',
        'buildDaemonHttpRunHeaders',
        'isTenantOwnedSessionName',
      ),
      ...from('packages/daemon/src/resources/artifact-tracking.ts', 'ArtifactOwner'),
      ...from('packages/daemon/src/server/upload-authority.ts', 'UploadAuthority'),
      ...from(UPLOAD_HTTP, 'AdmittedUploadAuthorizer'),
      ...from(
        HTTP_AUTHORIZATION,
        'HttpAuthHookContext',
        'HttpAuthHookResult',
        'HttpAuthHook',
        'HttpAuthDecision',
        'resolveToken',
        'readHeaderValue',
        'enforceDaemonToken',
        'authorizeAuxiliaryHttpRequest',
      ),
      // Every upload route authorizes through authorizeUpload: it names the command the
      // auth hook sees, and each route names its positionals.
      ...from(
        UPLOAD_HTTP,
        'AuxiliaryHttpAuthorizer',
        'buildUploadTicketAuthHeaders',
        'authorizeUpload',
      ),
      ...from(ARTIFACT_HTTP, 'DownloadableArtifactHttpAuthorizer'),
      // The diagnostics route's authorization: the same token/auth-hook gate as
      // the artifact routes, plus the tenant rule that decides which sessions a
      // caller may read a record from (#1801). `isTenantAddressableSessionName`
      // is that rule; the namespace it takes says whether the caller's sessions
      // were partitioned at all, which is what the naming side keys off.
      ...from(REQUEST_DIAGNOSTICS_HTTP, 'RequestDiagnosticsHttpAuthorizer'),
      ...from(SESSION_TENANT_SCOPE, 'TenantSessionNamespace', 'isTenantAddressableSessionName'),
    ],
  },
  {
    adrBullet:
      'JSON-RPC envelope shape, method naming, request id handling, or command request projection.',
    declarations: [
      ...from(
        KERNEL_CONTRACTS,
        'JsonRpcId',
        'JsonRpcRequestEnvelope',
        'jsonRpcRequestSchema',
        'CommandRpcParams',
        'commandRpcParamsSchema',
        'DaemonRequest',
        'DaemonRequestMeta',
        'SessionRuntimeHints',
        'SESSION_RUNTIME_PLATFORMS',
        'SessionRuntimePlatform',
        'daemonRuntimeSchema',
        'DaemonInstallSource',
        'DAEMON_LOCK_POLICIES',
        'DaemonLockPolicy',
        'LEASE_BACKENDS',
        'LeaseBackend',
        'SESSION_ISOLATION_MODES',
        'SessionIsolationMode',
        'RESPONSE_LEVELS',
        'ResponseLevel',
        'COORDINATE_UNITS',
        'CoordinateUnit',
      ),
      ...from(KERNEL_DEVICE, 'PLATFORM_SELECTORS', 'PlatformSelector'),
      ...from('packages/contracts/src/daemon-wire-request.ts', 'DaemonWireRequestMeta'),
      ...from('packages/contracts/src/device-pin.ts', 'DevicePin', 'DevicePinSelector'),
      ...from(
        'packages/contracts/src/device-inventory.ts',
        'DEVICE_PIN_SELECTOR_KEYS',
        'parseDevicePinSelector',
        'readDevicePin',
      ),
      // The CLI's projection of a command into the request the daemon receives.
      // Its embedded flag/option vocabulary is waived rather than listed — see
      // closure-policy.ts: those reach the peer inside DaemonRequest's untyped
      // `flags`/`input` bags, and ADR 0006 calls new flags additive.
      ...from('packages/command-surface/src/cli-grammar/types.ts', 'DaemonCommandRequest'),
      // The lease method vocabulary the client and daemon must agree on.
      ...from('packages/contracts/src/lease-scope.ts', 'LeaseRpcCommand'),
      // Producer side: the method vocabulary a released client sends, and the
      // projections that turn each method's params into a DaemonRequest.
      ...from(HTTP_RPC_ENVELOPE, 'JsonRpcRequest', 'JsonRpcResponse'),
      ...from(
        HTTP_RPC_METHODS,
        'COMMAND_RPC_METHODS',
        'INSTALL_FROM_SOURCE_RPC_METHODS',
        'RELEASE_MATERIALIZED_PATHS_RPC_METHODS',
        'LEASE_RPC_METHOD_TO_COMMAND',
        'SUPPORTED_RPC_METHODS',
        'isCommandRpcMethod',
        'methodToDaemonRequest',
        'parseCommandRpcParams',
        'toDaemonRequest',
        'toLeaseDaemonRequest',
        'toInstallFromSourceDaemonRequest',
        'toReleaseMaterializedPathsDaemonRequest',
      ),
      ...from(
        'packages/daemon/src/core/request-session-intake.ts',
        'resolveRequestSessionAtIntake',
      ),
      // Consumer side: the payload the client actually puts on the wire. A
      // client-only change here breaks an older daemon just as surely.
      ...from(CLIENT_RPC, 'buildHttpRpcPayload'),
      ...from(
        'packages/contracts/src/lease-scope.ts',
        'buildDaemonRpcRequest',
        'isLeaseRpcCommand',
        'leaseRpcMethodForCommand',
        'buildLeaseRpcParams',
      ),
    ],
  },
  {
    adrBullet:
      'Response, error, artifact, upload, or progress-stream framing that existing clients parse.',
    declarations: [
      ...from(
        KERNEL_CONTRACTS,
        'DaemonResponse',
        'DaemonResponseData',
        'ResponseCost',
        'ResponseCoordinates',
        'readResponseCoordinates',
        'DaemonArtifact',
        'DaemonArtifactType',
        'DaemonArtifactKnownType',
        'ScriptDeliveryFailure',
        'readScriptDeliveryFailure',
      ),
      ...from(
        'packages/contracts/src/replay.ts',
        'ReplaySuiteRecordingArtifacts',
        'ReplaySuiteRecordingArtifact',
      ),
      ...from(
        KERNEL_ERRORS,
        'DaemonError',
        'ErrorWireDetails',
        'DispatchDisclosure',
        'DiagnosticsRecordRef',
        'ErrorCause',
        'readDiagnosticsRecordRef',
      ),
      // "These are wire values" — the progress module says so itself: the daemon
      // serializes them onto the response stream and the CLI reconstructs them.
      ...from(
        REQUEST_PROGRESS,
        'RequestProgressEvent',
        'ReplayTestSuiteProgressEvent',
        'ReplayTestProgressEvent',
        'CommandProgressEvent',
      ),
      ...from(
        PROGRESS_PROTOCOL,
        'DaemonProgressEnvelope',
        'DaemonResponseEnvelope',
        'shouldStreamRequestProgress',
        'isDaemonProgressEnvelope',
        'isDaemonResponseEnvelope',
        'serializeDaemonProgressEnvelope',
        'serializeDaemonResponseEnvelope',
        'serializeDaemonRpcResponseEnvelope',
      ),
      ...from(
        HTTP_RPC_ENVELOPE,
        'createRpcError',
        'sendJson',
        'writeProgressEnvelope',
        'writeRpcResponseEnvelope',
        'jsonRpcCodeForNormalizedError',
      ),
      ...from(
        HTTP_ERRORS,
        'NormalizedHttpError',
        'statusCodeForNormalizedError',
        'sendRestJsonError',
        'failStreamedHttpResponse',
      ),
      ...from(
        UPLOAD_HTTP,
        'UploadPreflightBody',
        'UploadFinalizeBody',
        'readUploadPreflightBody',
        'readUploadFinalizeBody',
        'sendJson',
        'sendUploadedArtifactResponse',
      ),
      // The resumable-upload ticket the preflight response hands back.
      ...from('packages/daemon/src/server/resumable-upload.ts', 'BeginResumableUploadOptions'),
      // `NormalizedHttpError` is `ReturnType<typeof normalizeError>`, so the
      // function and its return type — not a type alias — are what fix the
      // REST error payload a released client parses.
      ...from(KERNEL_ERRORS, 'normalizeError', 'NormalizedError', 'NormalizeErrorContext'),
      ...from(ARTIFACT_HTTP, 'handleArtifactInventory', 'handleArtifactDownload'),
      // Producer and consumer of the diagnostics record body (#1801): what the
      // daemon streams back (status, content type/length) and what the client
      // accepts before it will name the fetched copy as the caller's log path.
      ...from(
        REQUEST_DIAGNOSTICS_HTTP,
        'REQUEST_DIAGNOSTICS_CONTENT_TYPE',
        'RequestDiagnosticsHttpOptions',
        'handleRequestDiagnostics',
      ),
      ...from(
        REMOTE_REQUEST_DIAGNOSTICS,
        'RemoteDiagnosticsEndpoint',
        'DiagnosticsHandoff',
        'RemoteDaemonErrorPayload',
        'localizeRemoteDaemonError',
        'fetchRemoteRequestDiagnostics',
      ),
      // Consumer side: what the client accepts back. A parser narrowed here
      // rejects a released daemon's response without any server change.
      ...from(
        CLIENT_RPC,
        'handleDaemonHttpResponseBody',
        'parseDaemonHttpResponseBody',
        'toDaemonHttpRpcError',
        'rejectDaemonHttpRpcError',
        'appErrorFromDaemonError',
        'resolveDaemonHttpResult',
      ),
      ...from(
        CLIENT_PROGRESS,
        'ProgressResponseFormat',
        'shouldReadDaemonProgressStream',
        'createInvalidDaemonResponseError',
      ),
      // Consumer side of the auxiliary /upload boundary: the shapes the client
      // expects back from preflight, direct/resumable, legacy and finalize, and
      // the parser that decides whether a daemon's preflight is usable at all.
      ...from(
        UPLOAD_CLIENT,
        'ARTIFACT_HASH_ALGORITHM',
        'UploadResponse',
        'UploadPreflightResponse',
        'UploadPreflightResult',
        'parseUploadPreflightResult',
        'isStringRecord',
        'requestUploadPreflight',
        'requestUploadControl',
        'uploadControlHeaders',
        'uploadScopeHeaders',
        'uploadDirectArtifact',
        'tryDirectUploadWithResume',
        'shouldRetryDirectUpload',
        'finalizeDirectUpload',
        'uploadLegacyArtifact',
      ),
      // The prepared artifact whose fields (sha256, sizeBytes, fileName,
      // artifactType, contentType) ARE the preflight body the daemon parses.
      ...from('packages/remote/src/upload-client-artifact.ts', 'PreparedUploadArtifact'),
      // Consumer side of the resumable 308 contract. Listing the daemon's
      // `handleResumableUpload` proves it still PRODUCES 308; it says nothing
      // about the client still CONSUMING the released one. These own which
      // offset headers are accepted (`x-upload-offset`, `upload-offset`,
      // `Range: bytes=0-N`) and what `Content-Range` a resumed PUT emits.
      //
      // `streamFileToHttpRequestAttempt` is listed despite its size, unlike
      // `createDaemonHttpServer` above: that one only dispatches to handlers
      // that are each digested, while this IS the resume state machine — it
      // decides whether a 308 continues the upload and what the next request
      // carries, so a change to its sequencing alone can break a released
      // daemon while every helper below keeps its digest.
      ...from(
        UPLOAD_STREAM,
        'MAX_UPLOAD_REDIRECTS',
        'UploadStreamResponse',
        'UploadHandoff',
        'streamFileToHttpRequest',
        'streamFileToHttpRequestAttempt',
        'buildUploadRequestHeaders',
        'isUploadRedirectStatus',
        'isUploadResumeStatus',
        'parseUploadResumeOffset',
        'parseNonNegativeIntegerHeader',
        'firstHeaderValue',
      ),
      // Consumer side of /artifacts/*: URL construction, the inventory/header/
      // body materialization the client performs, and the artifact fields it
      // rewrites on the way through.
      ...from(
        REMOTE_ARTIFACTS,
        'DaemonArtifactEndpoint',
        'RemoteDaemonArtifactEndpoint',
        'buildDaemonArtifactUrl',
        'isRemoteDaemon',
        'DownloadRemoteArtifactParams',
        'downloadRemoteArtifact',
        'FetchRemoteArtifactParams',
        'fetchRemoteArtifact',
        'materializeRemoteArtifacts',
        'downloadResponseArtifacts',
        'downloadOneArtifact',
        'DroppedArtifact',
        'resolveMaterializedArtifactPath',
        'resolveOrdinaryArtifactFallbackPath',
      ),
      // The client functions and types that write the remote open --save-script request field and
      // read the session-script artifact fields (ADR 0016).
      ...from(
        'packages/remote/src/session-script-destination.ts',
        'SessionScriptDelivery',
        'sendRemoteScriptOpen',
        'RemoteEndpoint',
      ),
      ...from(
        'packages/remote/src/script-version-publisher.ts',
        'publishScriptVersion',
        'PublishOutcome',
      ),
      ...from(
        ARTIFACT_DOWNLOAD,
        'RemoteArtifactRequest',
        'RemoteArtifactDownload',
        'RemoteArtifactFetch',
        'downloadRemoteArtifactFromUrl',
        'fetchRemoteArtifactFromUrl',
        'requestRemoteArtifact',
      ),
    ],
  },
];

/** Stable ledger key for a declaration: `<file>#<name>`. */
export function wireDeclarationKey(ref: WireDeclarationRef): string {
  return `${ref.file}#${ref.name}`;
}

export const WIRE_DECLARATIONS: readonly WireDeclarationRef[] = WIRE_SURFACE.flatMap(
  (group) => group.declarations,
);

/** Files the manifest draws declarations from. */
export const WIRE_SURFACE_FILES: readonly string[] = [
  ...new Set(WIRE_DECLARATIONS.map((ref) => ref.file)),
].sort();
