import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import {
  AppError,
  asAppError,
  readDiagnosticsRecordRef,
  toAppErrorCode,
  type DaemonError,
} from '@agent-device/kernel/errors';
import { sanitizeErrorCause } from '@agent-device/kernel/redaction';
import { createRequestId } from '@agent-device/host-kit/diagnostics';
import {
  type DaemonArtifactEndpoint,
  fetchRemoteArtifact,
  materializeRemoteArtifacts,
  settleScriptDeliveryReceiptOfFailure,
} from '@agent-device/remote/daemon-artifacts';
import { localizeRemoteDaemonError } from '@agent-device/remote/remote-request-diagnostics';
import type { DaemonInfo } from './daemon-client-metadata.ts';
import type { DaemonDispatch } from './daemon-client-request.ts';
import {
  DAEMON_REQUEST_MAX_BYTES,
  DAEMON_RPC_PROTOCOL_VERSION,
} from '@agent-device/contracts/daemon-http';
import { readVersion } from '@agent-device/host-kit/version';
import { DAEMON_TRANSPORT_REASONS } from './daemon-client-transport-reasons.ts';
import { buildDaemonRpcRequest, leaseScopeFromRequest } from '@agent-device/contracts/lease-scope';

export function handleDaemonHttpResponseBody(
  body: string,
  options: {
    info: DaemonInfo;
    req: DaemonWireRequest;
    stateDir: string;
    host: HostEnvironment;
    dispatch?: DaemonDispatch;
    skipRemoteDiagnostics?: boolean;
    resolve: (response: DaemonResponse | PromiseLike<DaemonResponse>) => void;
    reject: (error: unknown) => void;
  },
): void {
  const { info, req, stateDir, host, dispatch, resolve, reject } = options;
  try {
    const endpoint: DaemonArtifactEndpoint = {
      baseUrl: info.baseUrl,
      token: info.token,
      downloadHandoff: dispatch,
    };
    const parsed = parseDaemonHttpResponseBody(body);
    if (parsed.error) {
      void rejectDaemonHttpRpcError(parsed.error, { ...options, info: endpoint });
      return;
    }
    if (!parsed.result || typeof parsed.result !== 'object') {
      reject(
        new AppError('COMMAND_FAILED', 'Invalid daemon RPC response', {
          requestId: req.meta?.requestId,
          reason: DAEMON_TRANSPORT_REASONS.replyInvalid.reason,
        }),
      );
      return;
    }
    const artifactBaseUrl =
      info.baseUrl ??
      (req.command === 'debug_crashes' && req.meta?.clientArtifactPaths?.outDir && info.httpPort
        ? `http://127.0.0.1:${info.httpPort}`
        : undefined);
    const artifactEndpoint: DaemonArtifactEndpoint = {
      ...endpoint,
      baseUrl: artifactBaseUrl,
    };
    void resolveDaemonHttpResult(
      artifactEndpoint,
      req,
      parsed.result,
      { host, stateDir },
      resolve,
      reject,
    );
  } catch (err) {
    reject(
      new AppError(
        'COMMAND_FAILED',
        'Invalid daemon response',
        {
          requestId: req.meta?.requestId,
          reason: DAEMON_TRANSPORT_REASONS.replyInvalid.reason,
          line: body,
        },
        err instanceof Error ? err : undefined,
      ),
    );
  }
}

function parseDaemonHttpResponseBody(body: string): {
  result?: DaemonResponse;
  error?: { message?: string; data?: Record<string, unknown> };
} {
  return JSON.parse(body) as {
    result?: DaemonResponse;
    error?: { message?: string; data?: Record<string, unknown> };
  };
}

/**
 * #1801: a REMOTE daemon's error names a `logPath` on ITS host, so the failure
 * is rehydrated only after that record has been made readable here — the error
 * the caller sees then names a caller-local copy, or no path at all. A local
 * daemon shares the filesystem, so its error is rehydrated as-is.
 */
async function rejectDaemonHttpRpcError(
  error: { message?: string; data?: Record<string, unknown> },
  options: {
    info: DaemonArtifactEndpoint;
    req: DaemonWireRequest;
    stateDir: string;
    dispatch?: DaemonDispatch;
    skipRemoteDiagnostics?: boolean;
    reject: (error: unknown) => void;
  },
): Promise<void> {
  const { info, req, stateDir, dispatch, reject } = options;
  const requestId = req.meta?.requestId;
  const payload = toDaemonHttpRpcError(error);
  if (
    info.baseUrl &&
    payload.code === 'INVALID_ARGS' &&
    payload.details?.reason === 'insecure_credential_transport'
  ) {
    reject(
      new AppError('INVALID_ARGS', payload.message, {
        reason: payload.details.reason,
        hint: payload.hint,
        dispatched: 'no',
        requestId,
      }),
    );
    return;
  }
  if (options.skipRemoteDiagnostics) {
    payload.logPath = undefined;
    payload.diagnosticsRecord = undefined;
  }
  if (!info.baseUrl) {
    reject(appErrorFromDaemonError(payload, requestId));
    return;
  }
  const baseUrl = info.baseUrl;
  const localized = options.skipRemoteDiagnostics
    ? payload
    : await localizeRemoteDaemonError(payload, {
        endpoint: {
          baseUrl,
          token: info.token,
          tenantId: req.meta?.tenantId,
          leaseId: leaseScopeFromRequest(req).leaseId,
        },
        stateDir,
        requestId,
        handoff: dispatch,
      });
  const errorToReport = await settleFailedDeliveryReceipt(info, req, stateDir, localized);
  reject(appErrorFromDaemonError(errorToReport, requestId));
}

/**
 * Settles the batch delivery receipt (#4595) a failed remote answer names: a batch that stopped
 * mid-plan still delivers what its completed steps wrote, and the disclosure rides the error the
 * caller receives. Never throws, so a receipt that cannot settle still leaves the original failure.
 */
async function settleFailedDeliveryReceipt(
  info: DaemonArtifactEndpoint,
  req: DaemonWireRequest,
  stateDir: string,
  error: DaemonError,
): Promise<DaemonError> {
  if (!info.baseUrl) return error;
  try {
    return await settleScriptDeliveryReceiptOfFailure(
      { ...info, baseUrl: info.baseUrl },
      req,
      error,
      stateDir,
      fetchRemoteArtifact,
    );
  } catch {
    return error;
  }
}

function toDaemonHttpRpcError(error: {
  message?: string;
  data?: Record<string, unknown>;
}): DaemonError {
  const data = error.data ?? {};
  const cause = readDaemonErrorCause(data.cause);
  return {
    code: toAppErrorCode(data.code != null ? String(data.code) : undefined, 'COMMAND_FAILED'),
    message: String(data.message ?? error.message ?? 'Daemon RPC request failed'),
    cause,
    details:
      typeof data.details === 'object' && data.details
        ? (data.details as Record<string, unknown>)
        : undefined,
    hint: typeof data.hint === 'string' ? data.hint : undefined,
    diagnosticId: typeof data.diagnosticId === 'string' ? data.diagnosticId : undefined,
    logPath: typeof data.logPath === 'string' ? data.logPath : undefined,
    diagnosticsRecord: readDiagnosticsRecordRef(data.diagnosticsRecord),
    retriable: typeof data.retriable === 'boolean' ? data.retriable : undefined,
    supportedOn: typeof data.supportedOn === 'string' ? data.supportedOn : undefined,
  };
}

function readDaemonErrorCause(value: unknown): DaemonError['cause'] {
  return sanitizeErrorCause(value);
}

function appErrorFromDaemonError(error: DaemonError, requestId: string | undefined): AppError {
  return new AppError(
    toAppErrorCode(error.code, 'COMMAND_FAILED'),
    error.message,
    {
      ...(error.details ?? {}),
      hint: error.hint,
      diagnosticId: error.diagnosticId,
      logPath: error.logPath,
      logPathUnavailable: error.logPathUnavailable,
      diagnosticsRecord: error.diagnosticsRecord,
      retriable: error.retriable,
      ...(error.supportedOn === undefined ? {} : { supportedOn: error.supportedOn }),
      requestId,
    },
    error.cause,
  );
}

async function resolveDaemonHttpResult(
  info: DaemonArtifactEndpoint,
  req: DaemonWireRequest,
  result: DaemonResponse,
  client: { host: HostEnvironment; stateDir: string },
  resolve: (response: DaemonResponse | PromiseLike<DaemonResponse>) => void,
  reject: (error: unknown) => void,
): Promise<void> {
  try {
    if (!info.baseUrl || !result.ok) {
      resolve(result);
      return;
    }
    resolve(await materializeRemoteArtifacts(info, req, result, client.host, client.stateDir));
  } catch (error) {
    // The daemon answered, so the request ran; only bringing its artifacts here failed.
    reject(await discloseAnsweredRequestFailure(error, req));
  }
}

/** Never throws, so the request settles even if the disclosure module cannot load. */
async function discloseAnsweredRequestFailure(
  error: unknown,
  req: DaemonWireRequest,
): Promise<unknown> {
  try {
    const { discloseRequestFailure } = await import('./daemon-client-dispatch-disclosure.ts');
    return discloseRequestFailure(asAppError(error), req, true);
  } catch {
    return error;
  }
}

export function buildHttpRpcPayload(
  req: DaemonWireRequest,
  options: { includeTokenParam: boolean },
): ReturnType<typeof buildDaemonRpcRequest> {
  return buildDaemonRpcRequest(req, {
    id: req.meta?.requestId ?? createRequestId(),
    includeTokenParam: options.includeTokenParam,
  });
}

/** Throws before sending a serialized request that no daemon transport would read. */
export function refuseOversizedDaemonRequest(payload: string, requestId: string | undefined): void {
  const requestBytes = Buffer.byteLength(payload, 'utf8');
  if (requestBytes <= DAEMON_REQUEST_MAX_BYTES) return;
  throw new AppError('INVALID_ARGS', 'Daemon request exceeds the size limit', {
    reason: DAEMON_TRANSPORT_REASONS.requestTooLarge.reason,
    requestBytes,
    maxBytes: DAEMON_REQUEST_MAX_BYTES,
    requestId,
    daemonRequestSent: false,
    dispatched: 'no',
    hint: 'Split the replay suite or flow into smaller runs.',
  });
}

/** Who must upgrade so every link speaks the client's protocol. Client-local: never serialized. */
type ProtocolUpgradeSide = 'remote' | 'client' | 'client-and-proxy';

/** The `/health` link whose advertised RPC protocol differs from the client's. */
type SkewedHealthLink = Readonly<{
  service?: string;
  version?: string;
  rpcProtocolVersion: number;
}>;

/**
 * The refusal for a remote link on another RPC protocol. It names both versions and the side to
 * upgrade. `proxy` carries the proxy's service when the skewed link is the daemon behind it.
 */
export function incompatibleRemoteProtocolError(
  daemonBaseUrl: string,
  link: SkewedHealthLink,
  proxy: Readonly<{ service?: string }> | undefined,
): AppError {
  const clientVersion = readVersion();
  const upgradeSide: ProtocolUpgradeSide =
    link.rpcProtocolVersion < DAEMON_RPC_PROTOCOL_VERSION
      ? 'remote'
      : proxy
        ? 'client-and-proxy'
        : 'client';
  const service = link.service ?? 'daemon';
  const proxyName = proxy?.service ?? 'the proxy';
  const remote = proxy ? `the ${service} behind ${proxyName}` : `the remote ${service}`;
  const upgradeTarget = {
    remote: proxy ? remote : 'the remote host',
    client: 'this client',
    'client-and-proxy': `this client and on ${proxyName}`,
  }[upgradeSide];
  const remoteVersion = link.version ? `runs ${link.version}` : 'does not report its version';
  return new AppError(
    'COMMAND_FAILED',
    `Remote daemon RPC protocol is incompatible: this client runs agent-device ${clientVersion} (RPC protocol ${DAEMON_RPC_PROTOCOL_VERSION}); ${remote} ${remoteVersion} (RPC protocol ${link.rpcProtocolVersion}). Upgrade agent-device on ${upgradeTarget}.`,
    {
      daemonBaseUrl,
      clientVersion,
      remoteVersion: link.version,
      remoteService: link.service,
      supportedRpcProtocolVersion: DAEMON_RPC_PROTOCOL_VERSION,
      remoteRpcProtocolVersion: link.rpcProtocolVersion,
      upgradeSide,
      dispatched: 'no',
      hint: 'Retry after the upgrade. This check runs before any command is sent.',
    },
  );
}
