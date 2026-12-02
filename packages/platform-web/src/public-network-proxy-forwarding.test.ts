import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as net from 'node:net';
import { test, vi } from 'vitest';

const targetPorts = vi.hoisted(() => ({ http: 0, connect: 0 }));

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  return {
    ...actual,
    request: (options: http.RequestOptions) => {
      assert.equal(options.port, 80);
      assert.equal(options.host, '127.0.0.1');
      assert.equal(options.family, 4);
      return actual.request({ ...options, port: targetPorts.http });
    },
  };
});

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return {
    ...actual,
    connect: (...args: unknown[]) => {
      const options = args[0];
      if (typeof options === 'object' && options !== null && 'port' in options) {
        assert.equal(options.port, 443);
        assert.ok('host' in options);
        assert.ok('family' in options);
        assert.equal(options.host, '127.0.0.1');
        assert.equal(options.family, 4);
        return actual.connect({
          host: options.host,
          family: options.family,
          port: targetPorts.connect,
        });
      }
      return (actual.connect as (...values: unknown[]) => net.Socket)(...args);
    },
  };
});

vi.mock('./public-network-addresses.ts', () => ({
  admitPublicDestinationAddress: (hostname: string) => ({
    ok: true,
    hostname,
    address: '127.0.0.1',
    family: 4,
  }),
}));

import { startPublicNetworkProxy } from './public-network-proxy.ts';

test('absolute HTTP dials the admitted numeric address and strips proxy credentials', async () => {
  const received: { host?: string; authorization?: string; connection?: string; url?: string } = {};
  const target = http.createServer((request, response) => {
    received.host = request.headers.host;
    received.authorization = request.headers['proxy-authorization'];
    received.connection = request.headers.connection;
    received.url = request.url;
    response.end('public response');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address !== 'string');
  targetPorts.http = address.port;
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const authority = '8.8.8.8';
    const answer = await rawRequest(
      proxy.url,
      'GET http://' +
        authority +
        '/path?q=1 HTTP/1.1\r\nHost: ' +
        authority +
        '\r\nProxy-Authorization: Basic secret\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\n\r\n',
    );
    assert.match(answer, /^HTTP\/1\.1 200 /u);
    assert.match(answer, /public response/u);
    assert.deepEqual(received, {
      host: authority,
      authorization: undefined,
      connection: 'close',
      url: '/path?q=1',
    });
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

test('streams a POST body to the admitted numeric address', async () => {
  const target = http.createServer((request, response) => {
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.host, '8.8.8.8');
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => response.end(Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address !== 'string');
  targetPorts.http = address.port;
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const answer = await rawRequest(
      proxy.url,
      'POST http://8.8.8.8/form HTTP/1.1\r\nHost: 8.8.8.8\r\nContent-Length: 7\r\nContent-Type: text/plain\r\n\r\npayload',
    );
    assert.match(answer, /^HTTP\/1\.1 200 /u);
    assert.match(answer, /payload/u);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

test('forwards OPTIONS preflight to the admitted HTTP destination', async () => {
  const target = http.createServer((request, response) => {
    assert.equal(request.method, 'OPTIONS');
    response.writeHead(204, { 'access-control-allow-origin': '*' });
    response.end();
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address !== 'string');
  targetPorts.http = address.port;
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const answer = await rawRequest(
      proxy.url,
      'OPTIONS http://8.8.8.8/api HTTP/1.1\r\nHost: 8.8.8.8\r\nOrigin: http://example.com\r\nAccess-Control-Request-Method: POST\r\n\r\n',
    );
    assert.match(answer, /^HTTP\/1\.1 204 /u);
    assert.match(answer, /access-control-allow-origin: \*/iu);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

test('CONNECT tunnels only to the admitted numeric address', async () => {
  const target = net.createServer((socket) => {
    socket.once('data', (chunk) => {
      assert.equal(chunk.toString(), 'ping');
      socket.end('pong');
    });
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address !== 'string');
  targetPorts.connect = address.port;
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const authority = '8.8.8.8:443';
    const answer = await rawTunnel(
      proxy.url,
      'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n',
      'ping',
    );
    assert.match(answer, /^HTTP\/1\.1 200 Connection Established/u);
    assert.match(answer, /pong/u);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

test('ws upgrade tunnels only to the admitted numeric address', async () => {
  const target = http.createServer();
  target.on('upgrade', (request, socket) => {
    assert.equal(request.url, '/chat');
    assert.equal(request.headers.host, '8.8.8.8');
    assert.equal(request.headers['proxy-authorization'], undefined);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n',
    );
    socket.once('data', (chunk) => {
      assert.equal(chunk.toString(), 'ping');
      socket.end('pong');
    });
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address !== 'string');
  targetPorts.http = address.port;
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const answer = await rawTunnel(
      proxy.url,
      'GET ws://8.8.8.8/chat HTTP/1.1\r\nHost: 8.8.8.8\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
        'Proxy-Authorization: Basic secret\r\n\r\n',
      'ping',
    );
    assert.match(answer, /^HTTP\/1\.1 101 Switching Protocols/u);
    assert.match(answer, /pong/u);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

async function rawRequest(proxyUrl: string, request: string): Promise<string> {
  const url = new URL(proxyUrl);
  return await new Promise<string>((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname);
    const chunks: Buffer[] = [];
    socket.setTimeout(2_000, () => socket.destroy(new Error('Proxy response timed out.')));
    socket.once('error', reject);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.once('connect', () => socket.write(request));
  });
}

async function rawTunnel(proxyUrl: string, request: string, payload: string): Promise<string> {
  const url = new URL(proxyUrl);
  return await new Promise<string>((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname);
    const chunks: Buffer[] = [];
    let payloadSent = false;
    socket.setTimeout(2_000, () => socket.destroy(new Error('Proxy tunnel timed out.')));
    socket.once('error', reject);
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (!payloadSent && Buffer.concat(chunks).includes(Buffer.from('\r\n\r\n'))) {
        payloadSent = true;
        socket.write(payload);
      }
    });
    socket.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.once('connect', () => socket.write(request));
  });
}
