import http from 'node:http';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  closeLoopbackServer,
  createTestHostEnvironment,
  listenOnLoopback,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { DAEMON_HTTP_INSTANCE_MISMATCH_HEADER } from '@agent-device/contracts/daemon-http';
import { createEnsuredDaemonTransport } from '../index.ts';

// A dp request reads `android-dp-coordinates` from the `/health` gate it already passes, and is
// refused before any send to a daemon that does not report it, a replacement daemon included.

const DP = ['android-dp-coordinates'];

async function sendDpPress(
  health: () => Record<string, unknown>,
  onRpc?: (res: http.ServerResponse) => boolean,
  flags: Record<string, unknown> = {},
) {
  const routes: string[] = [];
  const server = http.createServer((req, res) => {
    routes.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') {
      res.end(JSON.stringify({ ok: true, ...health() }));
      return;
    }
    if (onRpc?.(res)) return;
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 'test', result: { ok: true, data: {} } }));
  });
  const root = mkdtempForTestSync('dp-coordinates-');
  try {
    const result = await createEnsuredDaemonTransport({ host: createTestHostEnvironment() })(
      {
        command: 'press',
        session: 'remote',
        positionals: ['200', '450'],
        flags: {
          daemonBaseUrl: `http://127.0.0.1:${await listenOnLoopback(server)}`,
          stateDir: path.join(root, 'state'),
          ...flags,
        },
        meta: { coordinateUnit: 'dp' },
      },
      { authToken: 'test' },
    ).catch((error: unknown) => error);
    return { result, routes };
  } finally {
    await closeLoopbackServer(server);
  }
}

const REFUSED = {
  code: 'UNSUPPORTED_OPERATION',
  details: { reason: 'dp_coordinates_unsupported', daemonRequestSent: false, dispatched: 'no' },
};

test.each([
  { name: 'reports android-dp-coordinates', capabilities: DP, answer: { ok: true }, sent: true },
  { name: 'does not report it', capabilities: ['script-artifacts'], answer: REFUSED, sent: false },
])('a dp request to a daemon that $name', async ({ capabilities, answer, sent }) => {
  const { result, routes } = await sendDpPress(() => ({ instanceId: 'daemon', capabilities }));

  expect(result).toMatchObject(answer);
  expect(routes).toEqual(sent ? ['/health', '/rpc'] : ['/health']);
});

test('a replacement daemon without android-dp-coordinates gets no resend', async () => {
  let replaced = false;
  const { result, routes } = await sendDpPress(
    () =>
      replaced
        ? { instanceId: 'legacy', capabilities: ['script-artifacts'] }
        : { instanceId: 'capable', capabilities: DP },
    (res) => {
      replaced = true;
      res.statusCode = 409;
      res.setHeader(DAEMON_HTTP_INSTANCE_MISMATCH_HEADER, 'true');
      res.end(
        JSON.stringify({ jsonrpc: '2.0', id: 'test', error: { code: -32000, message: 'x' } }),
      );
      return true;
    },
  );

  expect(result).toMatchObject(REFUSED);
  expect(routes).toEqual(['/health', '/rpc', '/health']);
});

// The checked route reads no `/health`, which is where `android-dp-coordinates` is reported.
test('a dp request on a checked connection still reads the capability from /health', async () => {
  const { result, routes } = await sendDpPress(
    () => ({ instanceId: 'daemon', capabilities: ['script-artifacts', 'checked-rpc'] }),
    undefined,
    { daemonRpc: 'checked' },
  );

  expect(result).toMatchObject(REFUSED);
  expect(routes).toEqual(['/health']);
});
