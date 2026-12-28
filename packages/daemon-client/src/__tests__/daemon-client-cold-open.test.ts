import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { expect, test } from 'vitest';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import type { DaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  closeLoopbackServer,
  createTestHostEnvironment,
  listenOnLoopback,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { sendRequest } from '../daemon-client-transport.ts';

const TIMEOUT_MS = 80;
const ANSWER_AFTER_MS = 250;

const progress = (coldStart: boolean) =>
  `${JSON.stringify({ type: 'progress', event: { type: 'command', status: 'progress', message: 'Working', coldStart } })}\n`;
const response = `${JSON.stringify({ type: 'response', response: { ok: true, data: {} } })}\n`;

/** Reports progress at once and answers long after the client's own limit. */
function slowDaemon(transport: 'socket' | 'http', coldStart: boolean): net.Server {
  if (transport === 'socket') {
    return net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        socket.write(progress(coldStart));
        setTimeout(() => socket.end(response), ANSWER_AFTER_MS);
      });
    });
  }
  return http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write(progress(coldStart));
    const answer = { jsonrpc: '2.0', id: 'cold', result: { ok: true, data: {} } };
    setTimeout(
      () => res.end(`${JSON.stringify({ type: 'response', response: answer })}\n`),
      ANSWER_AFTER_MS,
    );
  });
}

test.each<
  [string, 'socket' | 'http', boolean, Pick<DaemonWireRequest, 'command' | 'flags'>, boolean]
>([
  ['a cold open', 'socket', true, { command: 'open', flags: {} }, true],
  ['a cold open over HTTP', 'http', true, { command: 'open', flags: {} }, true],
  ['a warm open', 'socket', false, { command: 'open', flags: {} }, false],
  ['an open with --timeout', 'socket', true, { command: 'open', flags: { timeoutMs: 1 } }, false],
  ['another command', 'socket', true, { command: 'press', flags: {} }, false],
])('%s over %s outlasts its limit only after a cold start', async (...row) => {
  const [, transport, coldStart, request, answered] = row;
  const server = slowDaemon(transport, coldStart);
  const port = await listenOnLoopback(server);
  const baseDir = mkdtempForTestSync('agent-device-cold-open-');
  try {
    const sent = sendRequest(
      { token: 't', pid: process.pid, ...(transport === 'http' ? { httpPort: port } : { port }) },
      {
        token: 't',
        session: 'default',
        positionals: [],
        ...request,
        meta: { requestId: 'cold', requestProgress: 'command' },
      },
      transport,
      { baseDir } as DaemonPaths,
      TIMEOUT_MS,
      { host: createTestHostEnvironment() },
    );
    if (answered) await expect(sent).resolves.toMatchObject({ ok: true });
    else await expect(sent).rejects.toMatchObject({ details: { timeoutMs: TIMEOUT_MS } });
  } finally {
    await closeLoopbackServer(server);
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
