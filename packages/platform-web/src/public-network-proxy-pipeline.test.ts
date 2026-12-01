import assert from 'node:assert/strict';
import * as net from 'node:net';
import { test, vi } from 'vitest';

const resolver = vi.hoisted(() => ({
  calls: 0,
  forceDeadline: false,
  answerQueue: [] as { address: string; family: number }[][],
  pending: [] as ((answers: { address: string; family: number }[]) => void)[],
}));

vi.mock('@agent-device/host-kit/settle-within', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/settle-within')>();
  return {
    settleWithin: (work: () => Promise<unknown>, timeoutMs: number) => {
      if (!resolver.forceDeadline) return actual.settleWithin(work, timeoutMs);
      void work().catch(() => {});
      return Promise.resolve({ kind: 'deadline' as const });
    },
  };
});

vi.mock('node:dns/promises', () => ({
  lookup: () => {
    resolver.calls += 1;
    const answers = resolver.answerQueue.shift();
    if (answers) return Promise.resolve(answers);
    return new Promise<{ address: string; family: number }[]>((resolve) => {
      resolver.pending.push(resolve);
    });
  },
}));

import { startPublicNetworkProxy } from './public-network-proxy.ts';

test('one socket cannot pipeline admissions while its first DNS lookup stalls', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  const url = new URL(proxy.url);
  const socket = net.connect(Number(url.port), url.hostname);
  socket.on('error', () => {});
  let timedOut = false;
  socket.setTimeout(2_000, () => {
    timedOut = true;
    socket.destroy();
  });
  const closed = new Promise<void>((resolve) => socket.once('close', resolve));
  try {
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    const request = 'GET http://public.test/ HTTP/1.1\r\nHost: public.test\r\n\r\n';
    socket.write(request + request);
    await closed;
    assert.equal(timedOut, false, 'pipelined socket must close before the watchdog');
    assert.equal(resolver.calls, 1);
  } finally {
    resolver.pending.shift()?.([]);
    socket.destroy();
    await proxy.close();
  }
});

test('a timed-out lookup holds its admission slot until DNS settles', async () => {
  resolver.calls = 0;
  resolver.forceDeadline = true;
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    for (let index = 0; index < 8; index += 1) {
      const answer = await rawRequest(proxy.url);
      assert.match(answer, /x-agent-device-refusal: upstream_unavailable/iu);
    }
    assert.match(await rawRequest(proxy.url), /x-agent-device-refusal: capacity_exceeded/iu);
    assert.equal(resolver.calls, 8);
    resolver.pending.shift()?.([]);
    assert.match(await rawRequest(proxy.url), /x-agent-device-refusal: upstream_unavailable/iu);
    assert.equal(resolver.calls, 9);
  } finally {
    for (const resolve of resolver.pending.splice(0)) resolve([]);
    resolver.forceDeadline = false;
    await proxy.close();
  }
});

test('timed-out DNS work counts across proxy lifetimes until the lookups settle', async () => {
  resolver.calls = 0;
  resolver.forceDeadline = true;
  const proxies = [];
  try {
    for (let index = 0; index < 3; index += 1) {
      proxies.push(await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) }));
    }
    const [first, second, replacement] = proxies;
    assert.ok(first && second && replacement);
    for (const proxy of [first, second]) {
      const answers = await Promise.all(Array.from({ length: 8 }, () => rawRequest(proxy.url)));
      for (const answer of answers) {
        assert.match(answer, /x-agent-device-refusal: upstream_unavailable/iu);
      }
      await proxy.close();
    }
    assert.match(await rawRequest(replacement.url), /x-agent-device-refusal: capacity_exceeded/iu);
    assert.equal(resolver.calls, 16);
    resolver.pending.shift()?.([]);
    assert.match(
      await rawRequest(replacement.url),
      /x-agent-device-refusal: upstream_unavailable/iu,
    );
    assert.equal(resolver.calls, 17);
  } finally {
    for (const resolve of resolver.pending.splice(0)) resolve([]);
    resolver.forceDeadline = false;
    await Promise.all(proxies.map((proxy) => proxy.close()));
  }
});

test('a later DNS answer that rebinds to loopback is refused', async () => {
  resolver.calls = 0;
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  const url = new URL(proxy.url);
  const first = net.connect(Number(url.port), url.hostname);
  first.on('error', () => {});
  try {
    await new Promise<void>((resolve) => first.once('connect', resolve));
    first.write('GET http://public.test/ HTTP/1.1\r\nHost: public.test\r\n\r\n');
    await vi.waitFor(() => assert.equal(resolver.calls, 1));
    first.destroy();
    resolver.pending.shift()?.([{ address: '8.8.8.8', family: 4 }]);
    resolver.answerQueue.push([{ address: '127.0.0.1', family: 4 }]);
    const answer = await rawRequest(proxy.url);
    assert.match(answer, /^HTTP\/1\.1 403 /u);
    assert.match(answer, /x-agent-device-refusal: non_public_address/iu);
    assert.equal(resolver.calls, 2);
  } finally {
    first.destroy();
    resolver.answerQueue.length = 0;
    await proxy.close();
  }
});

async function rawRequest(proxyUrl: string): Promise<string> {
  const url = new URL(proxyUrl);
  return await new Promise<string>((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname);
    const chunks: Buffer[] = [];
    socket.setTimeout(2_000, () => socket.destroy(new Error('Proxy response timed out.')));
    socket.once('error', reject);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.once('connect', () =>
      socket.write('GET http://public.test/ HTTP/1.1\r\nHost: public.test\r\n\r\n'),
    );
  });
}
