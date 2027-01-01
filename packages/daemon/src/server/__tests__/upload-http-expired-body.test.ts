import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import net from 'node:net';
import {
  barrier,
  flushIO,
  holdPayloadWrites,
  keepSending,
  preflight,
  readResponses,
  startServer,
  TOKEN,
  watchAcceptedArtifactBytes,
  watchServer,
  withIO,
} from './upload-loopback.fixtures.ts';
import { closeLoopbackServer, skipWhenLoopbackUnavailable } from '@agent-device/test-kit';

for (const { path, started } of [
  { path: '/upload/preflight', started: false },
  { path: '/upload/direct', started: false },
  { path: '/upload/direct', started: true },
]) {
  const moment = started ? 'after' : 'before';
  test(`an expiry ${moment} ${path} starts to read still lets the client finish sending`, async (t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;
    const { server, port } = await startServer();
    const held = barrier();
    const release = barrier();
    const stat = fs.promises.stat.bind(fs.promises);
    let stats: { mockRestore: () => void } | undefined;
    const accepted = watchAcceptedArtifactBytes('payload');
    let socket: net.Socket | undefined;
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const direct = path === '/upload/direct';
      let target = path;
      if (direct) {
        const size = 64 * 1024 * 1024;
        const uploadId = await withIO(preflight(port, Buffer.alloc(0), size), 'the preflight');
        target = `${path}/${uploadId}`;
      }
      if (direct && !started) {
        // The direct route starts its upload pipe after this read, so the pipe starts expired.
        stats = vi.spyOn(fs.promises, 'stat').mockImplementation((async (
          file: fs.PathLike,
          options?: fs.StatOptions,
        ) => {
          if (String(file).endsWith('/payload')) {
            held.resolve();
            await release.promise;
          }
          return await stat(file, options);
        }) as typeof fs.promises.stat);
      }
      const watch = watchServer(server);
      socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
      const client = readResponses(socket);
      const admitted = watch.admitted(target);
      socket.write(
        `${direct ? 'PUT' : 'POST'} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n` +
          `Authorization: Bearer ${TOKEN}\r\nTransfer-Encoding: chunked\r\n\r\n`,
      );
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      const framed = Buffer.concat([Buffer.from('10000\r\n'), chunk, Buffer.from('\r\n')]);
      if (started) {
        socket.write(framed);
        await withIO(accepted.reached(chunk.length), 'the first bytes accepted');
      } else {
        await withIO(direct ? held.promise : admitted, 'the request admitted');
      }
      await flushIO();
      await vi.advanceTimersByTimeAsync(120_000);
      const [answer] = await withIO(client.responses(1), 'the typed answer');
      assert.equal(JSON.parse(answer?.body ?? '{}').reason, 'transfer_phase_timeout');
      release.resolve();
      await withIO(keepSending(socket, framed), 'the body bytes sent after the answer');
      assert.deepEqual(client.errors, [], 'no reset reached the client');
    } finally {
      socket?.destroy();
      release.resolve();
      stats?.mockRestore();
      accepted.restore();
      vi.useRealTimers();
      await closeLoopbackServer(server);
    }
  });
}

for (const path of ['/upload/preflight', '/upload/finalize']) {
  test(`an expired ${path} stops collecting its body`, async (t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;
    const { server, port } = await startServer();
    const request = new Promise<http.IncomingMessage>((resolve) =>
      server.prependOnceListener('request', resolve),
    );
    let socket: net.Socket | undefined;
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
      const client = readResponses(socket);
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\n` +
          `Transfer-Encoding: chunked\r\n\r\n1\r\n{\r\n`,
      );
      const body = await withIO(request, 'the request admitted');
      await flushIO();
      await vi.advanceTimersByTimeAsync(120_000);
      const [answer] = await withIO(client.responses(1), 'the typed answer');
      assert.equal(JSON.parse(answer?.body ?? '{}').reason, 'transfer_phase_timeout');
      socket.write('1\r\n \r\n');
      // The body flows freely only once its JSON reader has let go of it.
      await vi.waitFor(() => assert.equal(body.readableFlowing, true), 3_000);
    } finally {
      socket?.destroy();
      vi.useRealTimers();
      await closeLoopbackServer(server);
    }
  });
}

test('an expired upload closes its connection when its last bytes arrived unread', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const { server, port } = await startServer();
  const watch = watchServer(server);
  const writes = holdPayloadWrites();
  let socket: net.Socket | undefined;
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const size = 64 * 1024 * 1024;
    const uploadId = await withIO(preflight(port, Buffer.alloc(0), size), 'the preflight');
    const request = new Promise<http.IncomingMessage>((resolve) =>
      server.prependOnceListener('request', resolve),
    );
    socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    const client = readResponses(socket);
    socket.write(
      `PUT /upload/direct/${uploadId} HTTP/1.1\r\nHost: 127.0.0.1\r\n` +
        `Authorization: Bearer ${TOKEN}\r\nTransfer-Encoding: chunked\r\n\r\n`,
    );
    const body = await withIO(request, 'the upload admitted');
    // The file takes no bytes, so the upload pipe fills up and pauses the request.
    const chunk = `10000\r\n${'a'.repeat(64 * 1024)}\r\n`;
    for (let sent = 0; sent < 64 && body.readableFlowing !== false; sent += 1) {
      socket.write(chunk);
      await flushIO();
    }
    socket.write('1\r\na\r\n0\r\n\r\n');
    await vi.waitFor(() => assert.equal(body.complete, true), 3_000);
    assert.equal(body.readableEnded, false, 'the last bytes arrived and nothing read them');
    await vi.advanceTimersByTimeAsync(120_000);
    const [answer] = await withIO(client.responses(1), 'the typed answer');
    assert.equal(JSON.parse(answer?.body ?? '{}').reason, 'transfer_phase_timeout');
    await vi.advanceTimersByTimeAsync(5_000);
    await withIO(watch.connectionsClosed(), 'the server close');
    assert.deepEqual(client.errors, [], 'no reset reached the client');
  } finally {
    socket?.destroy();
    writes.release();
    vi.useRealTimers();
    await closeLoopbackServer(server);
  }
});
