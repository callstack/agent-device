import crypto from 'node:crypto';
import * as dns from 'node:dns/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import type { ResolvedAddress } from './public-network-addresses.ts';

const MAX_HEADERS_BYTES = 16 * 1024;
// Match Chromium’s default proxy socket pool, including background tunnels.
const MAX_CONNECTIONS_PER_PROXY = 32;
const MAX_CONNECTIONS_TOTAL = 64;
const MAX_PENDING_RESOLUTIONS_PER_PROXY = 8;
const MAX_PENDING_RESOLUTIONS_TOTAL = 16;
const MAX_TUNNEL_BYTES_EACH_WAY = 64 * 1024 * 1024;
const ADMISSION_TIMEOUT_MS = 5_000;
const IDLE_TIMEOUT_MS = 30_000;
let activeConnections = 0;
let pendingResolutionsTotal = 0;

export type PublicNetworkProxy = Readonly<{
  url: string;
  beginRouteProof(): Readonly<{ url: string; observed(): boolean }>;
  close(): Promise<void>;
}>;
export type PublicNetworkProxyOptions = Readonly<{
  currentHostInterfaces: () => Parameters<
    typeof import('./public-network-addresses.ts').admitPublicDestinationAddress
  >[2];
}>;
type Admission = {
  currentHostInterfaces: PublicNetworkProxyOptions['currentHostInterfaces'];
  admitPublicDestinationAddress: typeof import('./public-network-addresses.ts').admitPublicDestinationAddress;
  pendingResolutions: number;
};

type Refusal =
  | 'invalid_destination'
  | 'non_public_address'
  | 'local_interface_address'
  | 'capacity_exceeded'
  | 'upstream_unavailable';
type Destination = Readonly<{ hostname: string; port: number; host: string; path?: string }>;
type Connection = ReturnType<typeof ownConnection>;

/** A bounded loopback proxy owned by one confined managed browser session. */
export async function startPublicNetworkProxy(
  options: PublicNetworkProxyOptions,
): Promise<PublicNetworkProxy> {
  const { admitPublicDestinationAddress } = await import('./public-network-addresses.ts');
  let routeProof: { url: string; observed: boolean } | undefined;
  const connections = new Map<net.Socket, Connection>();
  const admission: Admission = {
    currentHostInterfaces: options.currentHostInterfaces,
    admitPublicDestinationAddress,
    pendingResolutions: 0,
  };
  const server = http.createServer({ maxHeaderSize: MAX_HEADERS_BYTES }, (request, response) => {
    const connection = connections.get(request.socket);
    if (!connection?.claim()) return;
    if (
      request.method === 'GET' &&
      routeProof &&
      request.url === routeProof.url &&
      request.headers.host === 'agent-device-proxy-proof.invalid'
    ) {
      routeProof.observed = true;
      response.writeHead(200, {
        connection: 'close',
        'content-type': 'text/html',
        'cache-control': 'no-store',
      });
      response.end('<!doctype html><title>Managed proxy route</title>');
      return;
    }
    void forwardHttp(request, response, admission, connection).catch(() => {
      if (!response.headersSent) refuseResponse(response, 502, 'upstream_unavailable');
      else response.destroy();
    });
  });
  server.maxHeadersCount = 64;
  server.headersTimeout = ADMISSION_TIMEOUT_MS;
  server.requestTimeout = IDLE_TIMEOUT_MS;
  server.keepAliveTimeout = 1_000;
  server.setTimeout(IDLE_TIMEOUT_MS, (socket) => socket.destroy());
  server.on('connection', (socket) => {
    if (
      connections.size >= MAX_CONNECTIONS_PER_PROXY ||
      activeConnections >= MAX_CONNECTIONS_TOTAL
    ) {
      socket.destroy();
      return;
    }
    activeConnections += 1;
    connections.set(
      socket,
      ownConnection(socket, () => {
        connections.delete(socket);
        activeConnections -= 1;
      }),
    );
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  for (const [event, forward] of [
    ['upgrade', forwardWebSocket],
    ['connect', forwardConnect],
  ] as const) {
    server.on(event, (request, stream, head) => {
      const client = request.socket;
      const connection = connections.get(client);
      if (!connection?.claim()) return;
      if (stream !== client) stream.on('error', () => client.destroy());
      connection.takeOver();
      void forward(request, connection, head, admission).catch(() => {
        refuseSocket(client, 502, 'upstream_unavailable');
      });
    });
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('Public network proxy has no TCP listener.');
  }
  let closing: Promise<void> | undefined;
  return {
    url: 'http://127.0.0.1:' + address.port,
    beginRouteProof() {
      const current = {
        url: `http://agent-device-proxy-proof.invalid/${crypto.randomBytes(16).toString('hex')}`,
        observed: false,
      };
      routeProof = current;
      return { url: current.url, observed: () => current.observed };
    },
    close() {
      closing ??= Promise.all([
        new Promise<void>((resolve) => server.close(() => resolve())),
        ...Array.from(connections.values(), (connection) => {
          connection.client.destroy();
          return connection.closed;
        }),
      ]).then(() => undefined);
      return closing;
    },
  };
}

function ownConnection(client: net.Socket, release: () => void) {
  const upstreams = new Set<net.Socket>();
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  let clientClosed = false;
  let claimed = false;
  const releaseIfClosed = () => {
    if (!clientClosed || upstreams.size) return;
    release();
    resolve();
  };
  const destroyClient = () => client.destroy();
  client.once('close', () => {
    clientClosed = true;
    for (const upstream of upstreams) upstream.destroy();
    releaseIfClosed();
  });
  return {
    client,
    closed,
    claim() {
      if (client.destroyed) return false;
      if (claimed) {
        client.destroy();
        return false;
      }
      claimed = true;
      return true;
    },
    takeOver() {
      client.on('error', destroyClient);
      client.once('end', destroyClient);
      client.setTimeout(IDLE_TIMEOUT_MS, destroyClient);
      client.pause();
      // Observe a disconnect during admission without consuming buffered tunnel data.
      client.read(0);
    },
    track(upstream: net.Socket) {
      upstreams.add(upstream);
      upstream.once('close', () => {
        upstreams.delete(upstream);
        releaseIfClosed();
      });
      return upstream;
    },
    startTunnel() {
      client.off('end', destroyClient);
    },
  };
}

async function forwardConnect(
  request: http.IncomingMessage,
  connection: Connection,
  head: Buffer,
  admission: Admission,
): Promise<void> {
  const { client } = connection;
  const target = connectDestination(request);
  if (target === undefined || head.length !== 0) {
    refuseSocket(client, 400, 'invalid_destination');
    return;
  }
  const admitted = await admitSocketDestination(target, client, admission);
  if (!admitted) return;
  const upstream = await dial(connection, admitted.address, admitted.family, target.port);
  if (client.destroyed) {
    upstream.destroy();
    return;
  }
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  bridgeSockets(connection, upstream);
}

function bridgeSockets(
  connection: Connection,
  upstream: net.Socket,
  head?: Buffer,
  upstreamHead?: Buffer,
): void {
  const { client } = connection;
  connection.startTunnel();
  const closeBoth = () => {
    client.destroy();
    upstream.destroy();
  };
  upstream.once('error', closeBoth);
  upstream.once('close', () => client.destroy());
  upstream.setTimeout(IDLE_TIMEOUT_MS, closeBoth);
  let toUpstream = 0;
  let toClient = 0;
  client.on('data', (chunk: Buffer) => {
    toUpstream += chunk.length;
    if (toUpstream > MAX_TUNNEL_BYTES_EACH_WAY) closeBoth();
  });
  upstream.on('data', (chunk: Buffer) => {
    toClient += chunk.length;
    if (toClient > MAX_TUNNEL_BYTES_EACH_WAY) closeBoth();
  });
  if (head?.length) upstream.write(head);
  if (upstreamHead?.length) client.write(upstreamHead);
  client.pipe(upstream);
  upstream.pipe(client);
  client.resume();
}

async function admitSocketDestination(
  target: Destination,
  client: net.Socket,
  admission: Admission,
): Promise<{ address: string; family: 4 | 6 } | undefined> {
  const result = await admit(target.hostname, admission);
  if (!result.ok) {
    refuseSocket(client, 403, result.reason);
    return undefined;
  }
  return client.destroyed ? undefined : result;
}

async function forwardWebSocket(
  request: http.IncomingMessage,
  connection: Connection,
  head: Buffer,
  admission: Admission,
): Promise<void> {
  const { client } = connection;
  const target = webSocketDestination(request);
  if (!target || head.length > MAX_HEADERS_BYTES) {
    refuseSocket(client, 400, 'invalid_destination');
    return;
  }
  const admitted = await admitSocketDestination(target, client, admission);
  if (!admitted) return;
  const headers: http.OutgoingHttpHeaders = { ...request.headers, host: target.host };
  for (const name of ['proxy-authorization', 'proxy-connection', 'proxy-authenticate']) {
    delete headers[name];
  }
  const upstream = requestUpstream(connection, {
    host: admitted.address,
    family: admitted.family,
    port: target.port,
    method: 'GET',
    path: target.path,
    headers,
    maxHeaderSize: MAX_HEADERS_BYTES,
    timeout: ADMISSION_TIMEOUT_MS,
  });
  const fail = () => refuseSocket(client, 502, 'upstream_unavailable');
  upstream.once('error', fail);
  upstream.once('timeout', () => {
    upstream.destroy();
    fail();
  });
  upstream.once('response', () => {
    upstream.destroy();
    fail();
  });
  upstream.once('upgrade', (answer, socket, upstreamHead) => {
    if (client.destroyed) {
      socket.destroy();
      return;
    }
    const accept = answer.headers['sec-websocket-accept'];
    if (typeof accept !== 'string' || answer.statusCode !== 101) {
      socket.destroy();
      fail();
      return;
    }
    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Connection: Upgrade',
      'Upgrade: websocket',
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    for (const name of ['sec-websocket-protocol', 'sec-websocket-extensions'] as const) {
      const value = answer.headers[name];
      if (typeof value === 'string') responseHeaders.push(`${name}: ${value}`);
    }
    client.write(`${responseHeaders.join('\r\n')}\r\n\r\n`);
    bridgeSockets(connection, socket, head, upstreamHead);
  });
  upstream.end();
}

async function forwardHttp(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  admission: Admission,
  connection: Connection,
): Promise<void> {
  const target = httpDestination(request);
  if (target === undefined) {
    refuseResponse(response, 400, 'invalid_destination');
    return;
  }
  const admitted = await admit(target.hostname, admission);
  if (!admitted.ok) {
    refuseResponse(response, 403, admitted.reason);
    return;
  }
  if (response.destroyed) return;
  const headers: http.OutgoingHttpHeaders = {
    ...request.headers,
    host: target.host,
    connection: 'close',
  };
  for (const name of [
    'proxy-authorization',
    'proxy-connection',
    'proxy-authenticate',
    'te',
    'trailer',
    'keep-alive',
  ]) {
    delete headers[name];
  }
  const upstream = requestUpstream(connection, {
    host: admitted.address,
    family: admitted.family,
    port: target.port,
    method: request.method,
    path: target.path,
    headers,
    maxHeaderSize: MAX_HEADERS_BYTES,
    timeout: IDLE_TIMEOUT_MS,
  });
  const closeUpstream = () => upstream.destroy();
  const connectTimer = setTimeout(closeUpstream, ADMISSION_TIMEOUT_MS);
  upstream.once('error', () => clearTimeout(connectTimer));
  upstream.once('socket', (socket) => {
    socket.once('connect', () => clearTimeout(connectTimer));
    socket.once('error', () => clearTimeout(connectTimer));
  });
  upstream.once('response', () => clearTimeout(connectTimer));
  request.once('aborted', closeUpstream);
  response.once('close', closeUpstream);
  upstream.once('error', () => {
    if (!response.headersSent) refuseResponse(response, 502, 'upstream_unavailable');
    else response.destroy();
  });
  upstream.once('timeout', closeUpstream);
  upstream.once('response', (answer) => {
    const answerHeaders = { ...answer.headers };
    for (const name of [
      'connection',
      'proxy-authenticate',
      'proxy-authorization',
      'proxy-connection',
      'transfer-encoding',
      'content-length',
      'upgrade',
    ]) {
      delete answerHeaders[name];
    }
    answerHeaders.connection = 'close';
    response.writeHead(answer.statusCode ?? 502, answerHeaders);
    answer.pipe(response);
  });
  let sent = 0;
  request.on('data', (chunk: Buffer) => {
    sent += chunk.length;
    if (sent > MAX_TUNNEL_BYTES_EACH_WAY) {
      upstream.destroy();
      request.destroy();
    }
  });
  request.pipe(upstream);
}

function requestUpstream(
  connection: Connection,
  options: http.RequestOptions & { host: string; family: 4 | 6 },
): http.ClientRequest {
  return http.request({
    ...options,
    createConnection: ({ port }) =>
      connection.track(
        net.createConnection({
          host: options.host,
          family: options.family,
          port: Number(port),
          timeout: options.timeout,
        }),
      ),
  });
}

function connectDestination(request: http.IncomingMessage): Destination | undefined {
  if (request.method !== 'CONNECT' || ambiguousHeaders(request)) return undefined;
  const authority = request.url;
  if (!authority || /[@/?#%\\\s]/u.test(authority)) return undefined;
  const match = /^(\[[^\]]+\]|[^:]+):([1-9][0-9]{0,4})$/u.exec(authority);
  if (!match) return undefined;
  const port = Number(match[2]);
  if (port !== 443) return undefined;
  const host = match[1];
  if (!host) return undefined;
  const parsed = parseAuthority(host);
  if (!parsed || distinctHeaderCount(request, 'host') !== 1) return undefined;
  const declared = parseAuthority(request.headers.host ?? '');
  if (!declared || declared.hostname !== parsed.hostname || declared.port !== port)
    return undefined;
  return { hostname: parsed.hostname, port, host: parsed.host };
}

function httpDestination(request: http.IncomingMessage): Destination | undefined {
  if (
    !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method ?? '') ||
    invalidHttpHeaders(request)
  )
    return undefined;
  return absoluteDestination(request, false);
}

function webSocketDestination(request: http.IncomingMessage): Destination | undefined {
  if (request.method !== 'GET' || invalidWebSocketHeaders(request)) return undefined;
  return absoluteDestination(request, true);
}

function absoluteDestination(
  request: http.IncomingMessage,
  webSocket: boolean,
): Destination | undefined {
  const raw = request.url;
  if (!raw || !(webSocket ? /^(?:http|ws):\/\//iu : /^http:\/\//iu).test(raw)) return undefined;
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return undefined;
  }
  if (
    (webSocket ? !['http:', 'ws:'].includes(target.protocol) : target.protocol !== 'http:') ||
    target.username ||
    target.password ||
    target.hash
  ) {
    return undefined;
  }
  const targetHostname = target.hostname.startsWith('[')
    ? target.hostname.slice(1, -1)
    : target.hostname;
  if (!hostMatchesTarget(request, targetHostname, Number(target.port || 80))) return undefined;
  if (Number(target.port || 80) !== 80) return undefined;
  return {
    hostname: targetHostname,
    port: Number(target.port || 80),
    host: target.host,
    path: target.pathname + target.search,
  };
}

function hostMatchesTarget(request: http.IncomingMessage, hostname: string, port: number): boolean {
  if (distinctHeaderCount(request, 'host') !== 1) return false;
  const declared = parseAuthority(request.headers.host ?? '');
  return declared !== undefined && declared.hostname === hostname && declared.port === port;
}

function invalidWebSocketHeaders(request: http.IncomingMessage): boolean {
  if (
    distinctHeaderCount(request, 'content-length') ||
    distinctHeaderCount(request, 'transfer-encoding') ||
    distinctHeaderCount(request, 'expect') ||
    distinctHeaderCount(request, 'upgrade') !== 1 ||
    distinctHeaderCount(request, 'connection') !== 1 ||
    distinctHeaderCount(request, 'sec-websocket-key') !== 1 ||
    distinctHeaderCount(request, 'sec-websocket-version') !== 1
  )
    return true;
  const key = request.headers['sec-websocket-key'];
  return (
    request.headers.upgrade?.toLowerCase() !== 'websocket' ||
    request.headers.connection?.toLowerCase() !== 'upgrade' ||
    request.headers['sec-websocket-version'] !== '13' ||
    typeof key !== 'string' ||
    !/^[A-Za-z0-9+/]{22}==$/u.test(key)
  );
}

function parseAuthority(raw: string): Destination | undefined {
  if (!raw || /[@/?#%\\\s]/u.test(raw)) return undefined;
  const match = /^(\[[^\]]+\]|[^:]+)(?::([1-9][0-9]{0,4}))?$/u.exec(raw);
  if (!match) return undefined;
  const explicitPort = match[2] === undefined ? undefined : Number(match[2]);
  if (explicitPort !== undefined && explicitPort > 65_535) return undefined;
  try {
    const url = new URL('http://' + raw + '/');
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      return undefined;
    return {
      hostname: url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname,
      port: explicitPort ?? 80,
      host: url.host,
    };
  } catch {
    return undefined;
  }
}

function ambiguousHeaders(request: http.IncomingMessage): boolean {
  if (
    distinctHeaderCount(request, 'content-length') ||
    distinctHeaderCount(request, 'transfer-encoding')
  )
    return true;
  if (distinctHeaderCount(request, 'upgrade') || distinctHeaderCount(request, 'expect'))
    return true;
  const connection = request.headers.connection;
  if (connection === undefined) return false;
  if (distinctHeaderCount(request, 'connection') !== 1) return true;
  return connection
    .split(',')
    .some((token) => !['close', 'keep-alive'].includes(token.trim().toLowerCase()));
}

function invalidHttpHeaders(request: http.IncomingMessage): boolean {
  if (
    distinctHeaderCount(request, 'content-length') > 1 ||
    distinctHeaderCount(request, 'transfer-encoding') > 1 ||
    (request.headers['content-length'] !== undefined &&
      request.headers['transfer-encoding'] !== undefined)
  )
    return true;
  const length = request.headers['content-length'];
  if (
    length !== undefined &&
    (!/^(?:0|[1-9][0-9]*)$/u.test(length) || Number(length) > MAX_TUNNEL_BYTES_EACH_WAY)
  )
    return true;
  if (
    request.headers['transfer-encoding'] !== undefined &&
    request.headers['transfer-encoding'].toLowerCase() !== 'chunked'
  )
    return true;
  if (distinctHeaderCount(request, 'upgrade') || distinctHeaderCount(request, 'expect'))
    return true;
  const connection = request.headers.connection;
  if (connection === undefined) return false;
  if (distinctHeaderCount(request, 'connection') !== 1) return true;
  return connection
    .split(',')
    .some((token) => !['close', 'keep-alive'].includes(token.trim().toLowerCase()));
}

function distinctHeaderCount(request: http.IncomingMessage, name: string): number {
  let count = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name) count += 1;
  }
  return count;
}

async function admit(hostname: string, admission: Admission) {
  try {
    let answers: readonly ResolvedAddress[] = [];
    if (!net.isIP(hostname)) {
      if (
        admission.pendingResolutions >= MAX_PENDING_RESOLUTIONS_PER_PROXY ||
        pendingResolutionsTotal >= MAX_PENDING_RESOLUTIONS_TOTAL
      ) {
        return { ok: false as const, reason: 'capacity_exceeded' as const };
      }
      admission.pendingResolutions += 1;
      pendingResolutionsTotal += 1;
      const outcome = await settleWithin(async () => {
        try {
          return await dns.lookup(hostname, { all: true, family: 4, verbatim: true });
        } finally {
          admission.pendingResolutions -= 1;
          pendingResolutionsTotal -= 1;
        }
      }, ADMISSION_TIMEOUT_MS);
      if (outcome.kind === 'deadline') {
        return { ok: false as const, reason: 'upstream_unavailable' as const };
      }
      const records = outcome.value;
      if (records.some((record) => record.family !== 4 && record.family !== 6)) {
        return { ok: false as const, reason: 'invalid_destination' as const };
      }
      answers = records as ResolvedAddress[];
    }
    return admission.admitPublicDestinationAddress(
      hostname,
      answers,
      admission.currentHostInterfaces(),
    );
  } catch {
    return { ok: false as const, reason: 'upstream_unavailable' as const };
  }
}

async function dial(
  connection: Connection,
  address: string,
  family: 4 | 6,
  port: number,
): Promise<net.Socket> {
  return await new Promise<net.Socket>((resolve, reject) => {
    const socket = connection.track(net.connect({ host: address, family, port }));
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Public network connection timed out.'));
    }, ADMISSION_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('Public network connection closed.'));
    });
  });
}

function refuseResponse(response: http.ServerResponse, status: number, reason: Refusal): void {
  if (response.destroyed) return;
  response.writeHead(status, {
    connection: 'close',
    'content-length': '0',
    'x-agent-device-refusal': reason,
  });
  response.end();
}

function refuseSocket(socket: net.Socket, status: number, reason: Refusal): void {
  if (socket.destroyed || socket.writableEnded) return;
  const timer = setTimeout(() => socket.destroy(), ADMISSION_TIMEOUT_MS);
  socket.once('close', () => clearTimeout(timer));
  socket.end(
    'HTTP/1.1 ' +
      status +
      ' Refused\r\nConnection: close\r\nContent-Length: 0\r\nx-agent-device-refusal: ' +
      reason +
      '\r\n\r\n',
    () => socket.destroy(),
  );
}
