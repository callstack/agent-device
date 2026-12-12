import { resolveCommandTimeoutPolicy } from '@agent-device/command-registry/registry';
import { resolveCommandRequestTimeoutMs } from '@agent-device/command-registry/timeout-policy';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import type { AgentDeviceDaemonTransport } from '@agent-device/contracts/client';
import type { RequestProgressSink } from '@agent-device/contracts/progress';
import type { RuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import { readDevicePin } from '@agent-device/contracts/device';
import { isRecord } from '@agent-device/kernel/record';
import { readOptionalStringArrayField, type DaemonResponse } from '@agent-device/kernel/contracts';
import {
  AppError,
  createRequestCanceledError,
  createRequestDeadlineError,
  malformedRequestDetails,
  normalizeError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { AsyncResource } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import net from 'node:net';
import type { Server as HttpServer } from 'node:http';
import type { DaemonInvokeFn, DaemonRequest } from '../../core/daemon-request.ts';
import {
  isReadOnlyRequest,
  resolveDaemonRequestResultDeadlineMs,
} from '../../core/daemon-command-registry.ts';
import { resolveRequestSessionAtIntake } from '../../core/request-session-intake.ts';
import {
  clearRequestAbortRegistration,
  isRequestCanceled,
  markRequestCanceled,
  registerRequestAbort,
  resolveRequestTrackingId,
  withRequestProgressSink,
} from '@agent-device/host-kit/request';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { consumeTextLines } from '@agent-device/host-kit/transport';
import { DAEMON_REQUEST_MAX_BYTES } from '@agent-device/contracts/daemon-http';
import { DAEMON_STARTUP_EXIT_CODES } from '@agent-device/daemon-contracts/daemon-registration-owner';

import {
  serializeDaemonProgressEnvelope,
  serializeDaemonResponseEnvelope,
  shouldStreamRequestProgress,
} from '@agent-device/daemon-contracts/request-progress-protocol';

export type DaemonServer = (net.Server | HttpServer) & {
  destroyConnections?: () => void;
};

type LocalRequestSource =
  | { kind: 'socket'; activeRequestIds: Set<string>; progress?: RequestProgressSink }
  | { kind: 'in-process'; signal?: AbortSignal };

async function dispatchLocalRequest(
  req: DaemonRequest,
  handleRequest: DaemonInvokeFn,
  source: LocalRequestSource,
): Promise<DaemonResponse> {
  const requestId = resolveRequestTrackingId(req.meta?.requestId, source.kind);
  req.meta = { ...req.meta, requestId };
  const registration = registerRequestAbort(requestId, undefined, {
    resultDeadlineMs: resolveDaemonRequestResultDeadlineMs(req),
    readOnly: isReadOnlyRequest(req),
  });
  const signal = source.kind === 'in-process' ? source.signal : undefined;
  let cancellation: Disposable | undefined;
  try {
    if (source.kind === 'socket') source.activeRequestIds.add(requestId);
    if (signal?.aborted || isRequestCanceled(requestId)) throw createRequestCanceledError();
    // An AbortSignal fires in the caller's context. The request registry belongs to the host.
    if (signal)
      cancellation = addAbortListener(
        signal,
        AsyncResource.bind(() => markRequestCanceled(requestId)),
      );
    return await withRequestProgressSink(
      source.kind === 'socket' ? source.progress : undefined,
      () => handleRequest(req),
    );
  } finally {
    cancellation?.[Symbol.dispose]();
    if (source.kind === 'socket') source.activeRequestIds.delete(requestId);
    clearRequestAbortRegistration(registration);
  }
}

export function createInProcessTransport(
  runtime: Pick<RuntimeStateHandle, 'run'> & { token: string },
  handleRequest: DaemonInvokeFn,
): AgentDeviceDaemonTransport {
  return (request, context) =>
    runtime.run(async () => {
      try {
        // The client and the session store must never share mutable request or response objects.
        const req = readLocalRequest({ ...structuredClone(request), token: runtime.token });
        const timeoutMs = resolveCommandRequestTimeoutMs(
          resolveCommandTimeoutPolicy(req.command),
          req,
        );
        const pending = dispatchLocalRequest(req, handleRequest, {
          kind: 'in-process',
          signal: context?.signal,
        });
        if (timeoutMs === undefined) return structuredClone(await pending);
        // Keep the registration until the handler drains, even if the caller's deadline wins.
        const outcome = await settleWithin(() => pending, timeoutMs);
        if (outcome.kind === 'deadline') {
          const requestId = req.meta?.requestId;
          markRequestCanceled(requestId);
          throw createRequestDeadlineError({ requestId, timeoutMs, daemonRequestSent: true });
        }
        return structuredClone(outcome.value);
      } catch (error) {
        return { ok: false, error: normalizeError(error) };
      }
    });
}

export function createSocketServer(handleRequest: DaemonInvokeFn): DaemonServer {
  const sockets = new Set<net.Socket>();
  const server: DaemonServer = net.createServer((socket) => {
    // An accepted socket loses the runtime that is listening, so its callbacks keep it explicitly.
    sockets.add(socket);
    socket.on(
      'close',
      AsyncResource.bind(() => sockets.delete(socket)),
    );
    let pending: PendingSocketRequest = EMPTY_PENDING_SOCKET_REQUEST;
    let inFlightRequests = 0;
    const activeRequestIds = new Set<string>();
    let canceledInFlight = false;
    // On disconnect, cancel only this connection's in-flight requests via their
    // request-scoped AbortSignals. That aborts runner work owned by those requests
    // without a global Apple runner abort, so an unrelated request's runner work
    // (or non-Apple work) is never torn down by another client's disconnect.
    const cancelInFlightRequests = () => {
      if (canceledInFlight || inFlightRequests === 0) return;
      canceledInFlight = true;
      for (const requestId of activeRequestIds) {
        markRequestCanceled(requestId);
      }
      emitDiagnostic({
        level: 'warn',
        phase: 'request_client_disconnected',
        data: {
          inFlightRequests,
        },
      });
    };
    socket.setEncoding('utf8');
    socket.on('close', AsyncResource.bind(cancelInFlightRequests));
    socket.on('error', AsyncResource.bind(cancelInFlightRequests));
    // An oversized request ends the connection, but only after the complete requests framed
    // before it are answered: the refusal is the last line this connection writes.
    let oversizedRequestRefusalPending = false;
    const refuseOversizedRequestWhenIdle = () => {
      if (!oversizedRequestRefusalPending || inFlightRequests > 0 || socket.destroyed) return;
      refuseOversizedSocketRequest(socket);
    };
    const answerSocketRequest = async (line: string): Promise<void> => {
      let response: DaemonResponse;
      inFlightRequests += 1;
      let streamProgress = false;
      try {
        const req = readLocalRequest(JSON.parse(line));
        streamProgress = shouldStreamRequestProgress(req);
        response = await dispatchLocalRequest(req, handleRequest, {
          kind: 'socket',
          activeRequestIds,
          progress: streamProgress
            ? (event) => {
                if (!socket.destroyed) socket.write(serializeDaemonProgressEnvelope(event));
              }
            : undefined,
        });
      } catch (error) {
        response = { ok: false, error: normalizeError(error) };
      } finally {
        inFlightRequests -= 1;
      }
      if (!socket.destroyed) {
        socket.write(
          streamProgress
            ? serializeDaemonResponseEnvelope(response)
            : `${JSON.stringify(response)}\n`,
        );
      }
    };
    const onData = AsyncResource.bind(async (chunk: string) => {
      if (oversizedRequestRefusalPending) return;
      const framed = frameSocketRequests(pending, chunk);
      pending = framed.pending;
      if (framed.oversized) {
        oversizedRequestRefusalPending = true;
        socket.off('data', onData);
      }
      for (const line of framed.lines) await answerSocketRequest(line);
      refuseOversizedRequestWhenIdle();
    });
    socket.on('data', onData);
  });
  server.destroyConnections = () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
  };
  return server;
}

/** The unterminated tail of a connection's input, with its UTF-8 size kept as it grows. */
type PendingSocketRequest = Readonly<{ text: string; bytes: number }>;

const EMPTY_PENDING_SOCKET_REQUEST: PendingSocketRequest = { text: '', bytes: 0 };

/**
 * Splits a chunk into the complete requests to answer. A request past the byte limit, framed or
 * still unterminated, ends the framing: the requests before it are answered, nothing after it is.
 * A chunk without a newline only grows the pending tail, so a large request costs one pass.
 */
function frameSocketRequests(
  pending: PendingSocketRequest,
  chunk: string,
): { lines: string[]; pending: PendingSocketRequest; oversized: boolean } {
  if (!chunk.includes('\n')) {
    const grown = { text: pending.text + chunk, bytes: pending.bytes + Buffer.byteLength(chunk) };
    if (grown.bytes > DAEMON_REQUEST_MAX_BYTES) {
      return { lines: [], pending: EMPTY_PENDING_SOCKET_REQUEST, oversized: true };
    }
    return { lines: [], pending: grown, oversized: false };
  }
  const parsed = consumeTextLines(pending.text, chunk);
  const oversizedLine = parsed.lines.findIndex(exceedsDaemonRequestLimit);
  if (oversizedLine !== -1) {
    const lines = parsed.lines.slice(0, oversizedLine);
    return { lines, pending: EMPTY_PENDING_SOCKET_REQUEST, oversized: true };
  }
  const rest = { text: parsed.buffer, bytes: Buffer.byteLength(parsed.buffer) };
  if (rest.bytes > DAEMON_REQUEST_MAX_BYTES) {
    return { lines: parsed.lines, pending: EMPTY_PENDING_SOCKET_REQUEST, oversized: true };
  }
  return { lines: parsed.lines, pending: rest, oversized: false };
}

function exceedsDaemonRequestLimit(text: string): boolean {
  return Buffer.byteLength(text, 'utf8') > DAEMON_REQUEST_MAX_BYTES;
}

function refuseOversizedSocketRequest(socket: net.Socket): void {
  const error = new AppError('INVALID_ARGS', 'Daemon request exceeds the size limit', {
    maxBytes: DAEMON_REQUEST_MAX_BYTES,
  });
  const response: DaemonResponse = { ok: false, error: normalizeError(error) };
  socket.end(`${JSON.stringify(response)}\n`);
}

function readLocalRequest(parsed: unknown): DaemonRequest {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return parsed as DaemonRequest;
  }
  // Only the runtime can issue internal capabilities and provenance.
  const { internal: _internal, ...request } = parsed as Record<string, unknown>;
  // Handlers join positionals into text, so a null or non-string element would reach them as
  // "" or "null". Refuse it here, with the same element check HTTP applies.
  try {
    readOptionalStringArrayField(request, 'positionals');
  } catch (error) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid request: ${error instanceof Error ? error.message.replace(/^\$\./, '') : 'positionals'}`,
      malformedRequestDetails(),
    );
  }
  if (isRecord(request.meta)) {
    request.meta = { ...request.meta, devicePin: readDevicePin(request.meta.devicePin) };
  }
  return { ...request, ...resolveRequestSessionAtIntake(request) } as DaemonRequest;
}

export function listenNetServer(server: net.Server): Promise<number> {
  return listenLoopbackServer(server, 'Failed to bind socket server');
}

export function listenHttpServer(server: HttpServer): Promise<number> {
  return listenLoopbackServer(server, 'Failed to bind HTTP server');
}

const DAEMON_LISTEN_REASONS = {
  // The host refused the daemon's loopback listen with EPERM or EACCES, as a sandbox around the
  // launching command does; `details.code` holds the errno code.
  denied: { reason: 'daemon_listen_denied' },
} as const satisfies ReasonTable<'daemon lifecycle'>;

const LISTEN_DENIED_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES']);

function listenLoopbackServer(
  server: net.Server | HttpServer,
  errorMessage: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      if (!error.code || !LISTEN_DENIED_CODES.has(error.code)) {
        reject(error);
        return;
      }
      reject(
        new AppError('COMMAND_FAILED', `${errorMessage}: listen ${error.code} on 127.0.0.1`, {
          reason: DAEMON_LISTEN_REASONS.denied.reason,
          code: error.code,
          exitCode: DAEMON_STARTUP_EXIT_CODES.listenDenied,
        }),
      );
    };
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      const address = server.address();
      if (typeof address === 'object' && address?.port) {
        resolve(address.port);
        return;
      }
      reject(new AppError('COMMAND_FAILED', errorMessage));
    });
  });
}
