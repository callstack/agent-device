const RPC_PREAUTH_TIMEOUT_MS = 5_000;

/** Bounds an RPC body read and its authentication without shortening dispatch. */
export function beginRpcPreauth(request: Request): {
  request: Request;
  signal: AbortSignal;
  finish: () => void;
} {
  const preauth = new AbortController();
  const deadline = setTimeout(
    () => preauth.abort(new Error('RPC ingress deadline exceeded')),
    RPC_PREAUTH_TIMEOUT_MS,
  );
  const onClientAbort = () => preauth.abort(request.signal.reason);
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
      finish,
    };
  } catch (error) {
    finish();
    throw error;
  }
}
