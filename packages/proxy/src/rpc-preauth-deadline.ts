import {
  AppError,
  createRequestCanceledError,
  type ReasonTable,
} from '@agent-device/kernel/errors';

const RPC_PREAUTH_TIMEOUT_MS = 5_000;
const PROXY_RPC_INGRESS_REASONS = {
  // Proxy RPC body or authentication did not finish before its deadline, so nothing was dispatched.
  preauthDeadlineExceeded: { reason: 'PROXY_RPC_PREAUTH_DEADLINE_EXCEEDED' },
} as const satisfies ReasonTable<'proxy RPC ingress'>;

/** Bounds an RPC body read and its authentication without shortening dispatch. */
export function beginRpcPreauth(request: Request): {
  request: Request;
  signal: AbortSignal;
  deadlineError: () => AppError | null;
  finish: () => void;
} {
  const preauth = new AbortController();
  let deadlineError: AppError | null = null;
  const deadline = setTimeout(() => {
    deadlineError = new AppError('COMMAND_FAILED', 'Proxy RPC ingress deadline exceeded', {
      reason: PROXY_RPC_INGRESS_REASONS.preauthDeadlineExceeded.reason,
      dispatched: 'no',
      retriable: true,
    });
    preauth.abort(deadlineError);
  }, RPC_PREAUTH_TIMEOUT_MS);
  const onClientAbort = () =>
    preauth.abort(createRequestCanceledError(undefined, request.signal.reason));
  const finish = () => {
    clearTimeout(deadline);
    request.signal.removeEventListener('abort', onClientAbort);
  };
  request.signal.addEventListener('abort', onClientAbort, { once: true });
  if (request.signal.aborted) onClientAbort();
  try {
    return {
      request: new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        duplex: 'half',
        signal: preauth.signal,
      } as RequestInit & { duplex: 'half' }),
      signal: preauth.signal,
      deadlineError: () => deadlineError,
      finish,
    };
  } catch (error) {
    finish();
    throw error;
  }
}
