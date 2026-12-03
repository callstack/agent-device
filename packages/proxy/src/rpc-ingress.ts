import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import {
  DAEMON_RPC_PREAUTH_REASONS,
  DAEMON_RPC_PREAUTH_TIMEOUT_MS,
} from '@agent-device/contracts/daemon-http';

/** The window in which an unauthenticated `/rpc` caller must send its body and authenticate. */
export type RpcPreauth = {
  /** Aborts at the deadline or when the client leaves. */
  signal: AbortSignal;
  /** Aborts only at the deadline. */
  deadline: AbortSignal;
  /**
   * Waits for the `authenticate` call that got the body, then ends the window. `null` when the
   * deadline came first. The slot stays held until that call settles.
   */
  authenticate<T>(pending: Promise<T>): Promise<T | null>;
  /** Ends the window. The slot is free once the `authenticate` call settled too. */
  end(): void;
};

/**
 * One proxy's pre-auth slots. A caller holds one from before its body is read until its
 * authentication ends. `null` when every slot is held.
 */
export function createRpcPreauthSlots(
  slots: number,
): (clientSignal: AbortSignal) => RpcPreauth | null {
  let free = slots;
  return (clientSignal) => {
    if (free === 0) return null;
    free -= 1;
    let holds = 1;
    const release = () => {
      holds -= 1;
      if (holds === 0) free += 1;
    };
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      release();
    };
    const deadline = AbortSignal.timeout(DAEMON_RPC_PREAUTH_TIMEOUT_MS);
    const signal = AbortSignal.any([clientSignal, deadline]);
    return {
      signal,
      deadline,
      authenticate: async (pending) => {
        holds += 1;
        void pending.then(release, release);
        try {
          return await awaitWithSignal(pending, signal);
        } catch (error) {
          if (deadline.aborted) return null;
          throw error;
        } finally {
          end();
        }
      },
      end,
    };
  };
}

/** The retryable answer to an `/rpc` caller that found every pre-auth slot held. */
export function preauthBusyResponse(): Response {
  const error = new AppError('COMMAND_FAILED', 'Too many unauthenticated requests', {
    reason: DAEMON_RPC_PREAUTH_REASONS.preauthBusy.reason,
    retriable: true,
  });
  return Response.json(
    {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: error.message, data: normalizeError(error) },
    },
    { status: 503 },
  );
}

/**
 * Reads a request body up to `maxBodyBytes`. When `signal` aborts it stops waiting but leaves the
 * stream alone: cancelling it would destroy a Node request before the refusal is written.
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
      await reader.cancel();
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
