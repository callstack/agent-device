import assert from 'node:assert/strict';
import * as net from 'node:net';
import { test } from 'vitest';
import { startPublicNetworkProxy } from './public-network-proxy.ts';

test('only the current nonce route proves browser traffic reached this proxy', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const first = proxy.beginRouteProof();
    assert.equal(first.observed(), false);
    const second = proxy.beginRouteProof();
    assert.notEqual(first.url, second.url);
    assert.equal(first.observed(), false);
    assert.equal(second.observed(), false);
    const answer = await rawRequest(
      proxy.url,
      `GET ${second.url} HTTP/1.1\r\nHost: agent-device-proxy-proof.invalid\r\n\r\n`,
    );
    assert.match(answer, /^HTTP\/1\.1 200 /u);
    assert.match(answer, /\r\nconnection: close\r\n/iu);
    assert.equal(second.observed(), true);
  } finally {
    await proxy.close();
  }
});

test('refuses private CONNECT and absolute HTTP', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const authority = '127.0.0.1:443';
    const tunnel = await rawRequest(
      proxy.url,
      'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n',
    );
    assert.match(tunnel, /^HTTP\/1\.1 403 /u);
    assert.match(tunnel, /x-agent-device-refusal: non_public_address/iu);

    const ordinary = await rawRequest(
      proxy.url,
      'GET http://127.0.0.1/private HTTP/1.1\r\nHost: 127.0.0.1' +
        '\r\nConnection: keep-alive, close\r\n\r\n',
    );
    assert.match(ordinary, /^HTTP\/1\.1 403 /u);
  } finally {
    await proxy.close();
  }
});

test('rejects ambiguous authorities and body framing before a socket is opened', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    for (const request of [
      'CONNECT 127.0.0.1:00080 HTTP/1.1\r\nHost: 127.0.0.1:80\r\n\r\n',
      'CONNECT user@127.0.0.1:80 HTTP/1.1\r\nHost: user@127.0.0.1:80\r\n\r\n',
      'CONNECT 8.8.8.8:25 HTTP/1.1\r\nHost: 8.8.8.8:25\r\n\r\n',
      'CONNECT 8.8.8.8:8080 HTTP/1.1\r\nHost: 8.8.8.8:8080\r\n\r\n',
      'GET http://8.8.8.8:25/ HTTP/1.1\r\nHost: 8.8.8.8:25\r\n\r\n',
      'GET ws://8.8.8.8:25/ HTTP/1.1\r\nHost: 8.8.8.8:25\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      'GET http://127.0.0.1/ HTTP/1.1\r\nHost: other.test\r\n\r\n',
      'POST http://127.0.0.1/ HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 67108865\r\n\r\n',
      'GET http://127.0.0.1/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: upgrade\r\nUpgrade: websocket\r\n\r\n',
      'GET http://127.0.0.1/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive, upgrade\r\n\r\n',
    ]) {
      const answer = await rawRequest(proxy.url, request);
      assert.match(answer, /^HTTP\/1\.1 400 /u, request);
    }
  } finally {
    await proxy.close();
  }
});

test('closing the proxy retires an open client connection', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  const url = new URL(proxy.url);
  const socket = net.connect(Number(url.port), url.hostname);
  socket.on('error', () => {});
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  const closed = new Promise<void>((resolve) => socket.once('close', resolve));
  await proxy.close();
  await closed;
  assert.equal(socket.destroyed, true);
});

test('limits idle client sockets before parsing another request', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  const url = new URL(proxy.url);
  const clients: net.Socket[] = [];
  try {
    for (let index = 0; index < 32; index += 1) {
      const socket = net.connect(Number(url.port), url.hostname);
      socket.on('error', () => {});
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      clients.push(socket);
    }
    const excess = net.connect(Number(url.port), url.hostname);
    excess.on('error', () => {});
    const closed = new Promise<void>((resolve) => excess.once('close', resolve));
    await closed;
    assert.equal(excess.destroyed, true);
    assert.ok(clients.every((client) => !client.destroyed));
  } finally {
    await proxy.close();
    for (const client of clients) client.destroy();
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
