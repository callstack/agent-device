import { AppError, normalizeError } from '@agent-device/kernel/errors';
import { DAEMON_RPC_PREAUTH_REASONS } from '@agent-device/contracts/daemon-http';
import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';

/** The retryable answer to an `/rpc` caller that found every pre-auth slot held. */
export function preauthBusyResponse(): Response {
  const error = new AppError('COMMAND_FAILED', 'Too many unauthenticated requests', {
    reason: DAEMON_RPC_PREAUTH_REASONS.preauthBusy.reason,
    dispatched: 'no',
    retriable: true,
  });
  return Response.json(
    {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: error.message, data: normalizeError(error) },
    },
    { status: 503, headers: { connection: 'close' } },
  );
}

/**
 * Per Node adapter request: lets later requests on its socket run. Runs once the caller is
 * admitted with its body read, since its answer can then no longer close the socket.
 */
export const laterRequestReleases = new WeakMap<Request, () => void>();

/**
 * Reads a request body up to `maxBodyBytes`. When `signal` aborts it stops waiting but leaves the
 * stream alone: cancelling it would destroy a Node request before the refusal is written. Over the
 * limit, it starts the cancel without waiting for it, since a source may never settle it.
 */
export async function readRequestText(
  request: Request,
  maxBodyBytes: number,
  tooLargeMessage: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bodyBytes = 0;
  for (;;) {
    const { done, value } = await awaitWithSignal(reader.read(), signal);
    if (done) break;
    bodyBytes += value.byteLength;
    if (bodyBytes > maxBodyBytes) {
      reader.cancel().catch(() => {});
      throw new AppError('INVALID_ARGS', tooLargeMessage);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;

/** Refuses an `/rpc` body that is not JSON, or not one object, as the daemon itself does. */
export function refuseInvalidRpcEnvelope(body: string): Response | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return rpcRefusalResponse(JSON_RPC_PARSE_ERROR, 'Parse error');
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return null;
  return rpcRefusalResponse(JSON_RPC_INVALID_REQUEST, 'Invalid Request');
}

function rpcRefusalResponse(code: number, message: string): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      id: null,
      error: {
        code,
        message,
        data: normalizeError(new AppError('INVALID_ARGS', message)),
      },
    },
    { status: 400 },
  );
}
