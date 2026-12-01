import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as net from 'node:net';
import { test, vi } from 'vitest';

const transport = vi.hoisted(() => ({
  accept: undefined as ((socket: net.Socket) => void) | undefined,
  dial: undefined as (() => net.Socket) | undefined,
  lookup: undefined as (() => Promise<never[]>) | undefined,
}));

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) =>
      actual.createServer(...args).on('connection', (socket) => {
        transport.accept?.(socket);
      }),
  };
});

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return {
    ...actual,
    connect: (options: net.NetConnectOpts) => transport.dial?.() ?? actual.connect(options),
    createConnection: (options: net.NetConnectOpts) =>
      'port' in options && options.port === 80 && transport.dial
        ? transport.dial()
        : actual.createConnection(options),
  };
});

vi.mock('node:dns/promises', () => ({
  lookup: () => transport.lookup?.() ?? Promise.resolve([]),
}));

import { startPublicNetworkProxy } from './public-network-proxy.ts';

const requests = {
  HTTP: (host: string) => `GET http://${host}/ HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
  CONNECT: (host: string) => `CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`,
  Upgrade: (host: string) =>
    `GET ws://${host}/chat HTTP/1.1\r\nHost: ${host}\r\n` +
    'Connection: Upgrade\r\nUpgrade: websocket\r\n' +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
};

test.each(['CONNECT', 'Upgrade'] as const)(
  '%s flushes a refusal and closes both sides',
  async (route) => {
    const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
    const { client, accepted } = await openClient(proxy.url);
    try {
      const closed = once(accepted, 'close');
      let response = '';
      client.setEncoding('utf8').on('data', (chunk) => {
        response += chunk;
      });
      const ended = once(client, 'end');
      client.write(requests[route]('127.0.0.1'));
      await ended;
      await closed;
      assert.match(response, /^HTTP\/1\.1 403 /u);
      assert.match(response, /x-agent-device-refusal: non_public_address\r\n\r\n/iu);
      assert.equal(client.writableEnded, false);
    } finally {
      client.destroy();
      await proxy.close();
    }
  },
);

test.each(['CONNECT', 'Upgrade'] as const)(
  '%s owns a canceled client during DNS lookup',
  async (route) => {
    const started = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<never[]>();
    transport.lookup = () => {
      started.resolve();
      return lookup.promise;
    };
    const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
    const { client, accepted } = await openClient(proxy.url);
    try {
      const closed = new Promise<void>((resolve) => accepted.once('close', resolve));
      client.write(requests[route]('public.test'));
      await started.promise;
      client.resetAndDestroy();
      await closed;

      const proof = proxy.beginRouteProof();
      const answer = await fetchThroughProxy(proxy.url, proof.url);
      assert.match(answer, /^HTTP\/1\.1 200 /u);
      assert.equal(proof.observed(), true);
    } finally {
      lookup.resolve([]);
      transport.lookup = undefined;
      client.destroy();
      await proxy.close();
    }
  },
);

test.each([
  ['CONNECT', 'client'],
  ['CONNECT', 'proxy'],
  ['Upgrade', 'proxy'],
  ['HTTP', 'proxy'],
] as const)(
  '%s pending dial closes on %s shutdown and holds its slot until close',
  async (route, source) => {
    const started = Promise.withResolvers<void>();
    const destroying = Promise.withResolvers<void>();
    const upstream = new net.Socket();
    Object.defineProperty(upstream, 'connecting', { value: true });
    const closed = once(upstream, 'close');
    const destroy = upstream._destroy.bind(upstream);
    let finishDestroy: (() => void) | undefined;
    vi.spyOn(upstream, '_destroy').mockImplementation((error, callback) => {
      finishDestroy = () => {
        finishDestroy = undefined;
        destroy(error, callback);
      };
      destroying.resolve();
    });
    transport.dial = () => {
      started.resolve();
      return upstream;
    };
    const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
    const { client } = await openClient(proxy.url);
    try {
      client.write(requests[route]('8.8.8.8'));
      await started.promise;
      if (source === 'client') {
        client.end();
        await destroying.promise;
      }
      let proxyClosed = false;
      const closing = proxy.close().then(() => {
        proxyClosed = true;
      });
      await destroying.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(proxyClosed, false);
      assert.ok(finishDestroy);
      finishDestroy();
      await closed;
      await closing;
    } finally {
      transport.dial = undefined;
      client.destroy();
      upstream.destroy();
      finishDestroy?.();
      await proxy.close();
    }
  },
);

async function openClient(proxyUrl: string) {
  const url = new URL(proxyUrl);
  const accepted = Promise.withResolvers<net.Socket>();
  transport.accept = accepted.resolve;
  const client = net.createConnection({
    host: url.hostname,
    port: Number(url.port),
    allowHalfOpen: true,
  });
  try {
    await once(client, 'connect');
    return { client, accepted: await accepted.promise };
  } finally {
    transport.accept = undefined;
  }
}

async function fetchThroughProxy(proxyUrl: string, url: string): Promise<string> {
  const { client } = await openClient(proxyUrl);
  try {
    let response = '';
    client.setEncoding('utf8').on('data', (chunk) => {
      response += chunk;
    });
    const ended = once(client, 'end');
    client.write(`GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\n\r\n`);
    await ended;
    return response;
  } finally {
    client.destroy();
  }
}
