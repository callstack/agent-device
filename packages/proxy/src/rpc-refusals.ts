import { AppError, normalizeError, type ReasonTable } from '@agent-device/kernel/errors';

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const PROXY_RPC_INGRESS_REASONS = {
  // Proxy RPC body or authentication did not finish before its deadline, so nothing was dispatched.
  preauthDeadlineExceeded: { reason: 'PROXY_RPC_PREAUTH_DEADLINE_EXCEEDED' },
} as const satisfies ReasonTable<'proxy RPC ingress'>;

export function rpcPreauthDeadlineError(): AppError {
  return new AppError('COMMAND_FAILED', 'Proxy RPC ingress deadline exceeded', {
    reason: PROXY_RPC_INGRESS_REASONS.preauthDeadlineExceeded.reason,
    dispatched: 'no',
    retriable: true,
  });
}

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

/** An `/rpc` failure in the JSON-RPC envelope the client reads its error code and message from. */
export function rpcErrorResponse(rpcId: string | number | null, error: unknown): Response {
  const normalized = normalizeError(error);
  const invalidArgs = normalized.code === 'INVALID_ARGS';
  const capacityExceeded = normalized.details?.reason === 'PROXY_RPC_BODY_CAPACITY_EXCEEDED';
  const preauthDeadline =
    normalized.details?.reason === PROXY_RPC_INGRESS_REASONS.preauthDeadlineExceeded.reason;
  return Response.json(
    {
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: invalidArgs ? -32602 : -32000, message: normalized.message, data: normalized },
    },
    { status: invalidArgs ? 400 : capacityExceeded ? 503 : preauthDeadline ? 408 : 500 },
  );
}
