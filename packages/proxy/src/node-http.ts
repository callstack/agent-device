import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { TLSSocket } from 'node:tls';
import { nodeHttpRequestUrl } from '@agent-device/contracts/daemon-http';
import type { DaemonProxy } from './daemon-proxy.ts';
import { laterRequestReleases, preauthBusyResponse } from './rpc-ingress.ts';

/** Per socket, whether its latest request scheduled a close, known once it is admitted or answered. */
const socketCloses = new WeakMap<Socket, Promise<boolean>>();

export async function serveProxyRequest(
  proxy: DaemonProxy,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const closes = Promise.withResolvers<boolean>();
  const earlier = socketCloses.get(req.socket);
  socketCloses.set(req.socket, closes.promise);
  try {
    const url = requestUrl(req);
    let response: Response;
    // The close would drop its answer, so a request behind one never reaches the proxy.
    if (earlier && (await earlier)) response = preauthBusyResponse();
    // Fetch refuses TRACE. node:http rejects TRACK and routes CONNECT to the 'connect' event.
    else if (req.method === 'TRACE' || !url)
      response = new Response(null, { status: req.method === 'TRACE' ? 404 : 400 });
    else {
      const request = toWebRequest(url, req, res);
      laterRequestReleases.set(request, () => closes.resolve(false));
      response = await proxy.handle(request);
    }
    // An answer sent before the body was read, such as an early refusal, closes the connection
    // instead of leaving Node to read and discard the rest of that body.
    const closing = !req.complete || response.headers.get('connection') === 'close';
    closes.resolve(closing);
    res.statusCode = response.status;
    for (const [name, value] of response.headers) res.setHeader(name, value);
    if (closing) res.setHeader('connection', 'close');
    if (!response.body) return void res.end();
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), res);
  } finally {
    closes.resolve(true);
  }
}

/** `null` when the Host header and path do not form a URL that Fetch accepts. */
function requestUrl(req: IncomingMessage): URL | null {
  return nodeHttpRequestUrl(req.url, req.rawHeaders, req.socket instanceof TLSSocket);
}

function toWebRequest(url: URL, req: IncomingMessage, res: ServerResponse): Request {
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(url, {
    method,
    headers: toWebHeaders(req),
    signal: clientGoneSignal(req, res),
    ...(hasBody
      ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' as const }
      : {}),
  });
}

function toWebHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

function clientGoneSignal(req: IncomingMessage, res: ServerResponse): AbortSignal {
  const clientGone = new AbortController();
  const abortIfResponseIncomplete = () => {
    if (res.writableFinished || clientGone.signal.aborted) return;
    clientGone.abort(new Error('Proxy client disconnected before the response ended'));
  };
  req.on('aborted', abortIfResponseIncomplete);
  res.on('close', abortIfResponseIncomplete);
  if (res.closed) abortIfResponseIncomplete();
  return clientGone.signal;
}
