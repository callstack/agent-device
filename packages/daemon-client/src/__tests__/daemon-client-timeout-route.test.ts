// Timeout recovery through the real socket/HTTP route. Connection counts distinguish the timed-out
// RPC from the fresh liveness probe. Confirmed reset controls use owned registration children;
// missing or superseded identity must retain state. No control signals an unrelated process.

import type { DaemonWireRequest } from '@agent-device/contracts/command';
import net from 'node:net';
import http from 'node:http';

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { beforeEach, afterEach, test, vi } from 'vitest';

const { mockRunCmdSync, mockEmitDiagnostic } = vi.hoisted(() => ({
  mockRunCmdSync: vi.fn(),
  mockEmitDiagnostic: vi.fn(),
}));

// Records what the route reported while still emitting for real: the timeout's own diagnostic is
// expected, a transport-failure diagnostic for the same request is not.
vi.mock('@agent-device/host-kit/diagnostics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/diagnostics')>();
  return {
    ...actual,
    emitDiagnostic: (...args: Parameters<typeof actual.emitDiagnostic>) => {
      mockEmitDiagnostic(...args);
      actual.emitDiagnostic(...args);
    },
  };
});

vi.mock('@agent-device/host-kit/command', async () => {
  const actual = await vi.importActual<typeof import('@agent-device/host-kit/command')>(
    '@agent-device/host-kit/command',
  );
  return { ...actual, runCmdSync: mockRunCmdSync };
});

import { AppError } from '@agent-device/kernel/errors';
import { isProcessAlive } from '@agent-device/host-kit/process';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import { DAEMON_HTTP_INSTANCE_MISMATCH_HEADER } from '@agent-device/contracts/daemon-http';
import { sendRequest } from '../daemon-client-transport.ts';
import type { DaemonInfo } from '../daemon-client-metadata.ts';
import type { DaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  closeLoopbackServer,
  listenOnLoopback,
  type LoopbackServer,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
  createTestHostEnvironment,
} from '@agent-device/test-kit';

import {
  spawnRegisteredDaemonFixture,
  waitForRegisteredDaemonFixture,
  finishRegisteredDaemonFixtures,
} from './registered-daemon-fixture.ts';

async function registeredOwner(paths: DaemonPaths, port: number, transport: 'http' | 'socket') {
  const child = spawnRegisteredDaemonFixture(
    paths,
    {
      ...(transport === 'http' ? { httpPort: port } : { socketPort: port }),
      token: 'test-token',
      version: 'test',
      codeOrigin: 'checkout',
      codeSignature: 'test',
    },
    undefined,
  );
  return await waitForRegisteredDaemonFixture(paths, child);
}

const TIMEOUT_MS = 60;

// A reset-ELIGIBLE policy command — exercised only if the probe finds the daemon unresponsive;
// `open` is the command from the motivating report (#3177). A preserve-daemon command (`snapshot`)
// makes no reset reachable, so the probe must never run for it.
const RESET_POLICY_COMMAND = PUBLIC_COMMANDS.open;
const PRESERVE_POLICY_COMMAND = PUBLIC_COMMANDS.snapshot;

function dummyStatePaths(): DaemonPaths {
  const baseDir = path.join(
    mkdtempForTestSync('agent-device-timeout-route-test'),
    'agent-device-timeout-route-test',
  );
  const paths: DaemonPaths = {
    baseDir,
    infoPath: path.join(baseDir, 'daemon.json'),
    lockPath: path.join(baseDir, 'daemon.lock'),
    logPath: path.join(baseDir, 'daemon.log'),
    allocationsDir: path.join(baseDir, 'allocations'),
    sessionsDir: path.join(baseDir, 'sessions'),
  };
  return paths;
}

// The start time the seeded registration and the request's DaemonInfo agree on. The ownership
// fence only deletes a record that MATCHES the timed-out daemon on pid and start time, so a row
// that expects removal has to name both. The pid is the test process, which fails the identity
// gate (`isAgentDeviceDaemonProcess`) on its real start time: these tests prove WHICH branch the
// route takes and never signal a process.
const TEST_DAEMON_START_TIME = 'test-start-time';
// A registration whose pid and start time BOTH differ from the timed-out daemon: proof of a
// replacement (#3125), which the ownership fence must refuse to delete.
const REPLACEMENT_DAEMON_PID = 99_999;

function seedRegistration(paths: DaemonPaths, owner: { pid: number; startTime: string }): void {
  fs.mkdirSync(paths.baseDir, { recursive: true });
  fs.writeFileSync(
    paths.infoPath,
    JSON.stringify({ pid: owner.pid, processStartTime: owner.startTime }),
  );
}

function seedProtocolLockDir(paths: DaemonPaths, owner: { pid: number; startTime: string }): void {
  // `daemon.lock` is the ADR 0030 directory, not a file: seeding it shaped like production means
  // a reset that still deleted it out-of-band would be RECLAIMING someone else's lock, and the
  // survival assertion below catches that. (The pre-fix `unlinkSync` even failed on this shape.)
  fs.mkdirSync(path.join(paths.lockPath), { recursive: true });
  fs.writeFileSync(
    path.join(paths.lockPath, 'owner.json'),
    JSON.stringify({ pid: owner.pid, startTime: owner.startTime, acquiredAtMs: Date.now() }),
  );
}

function buildRequest(
  command: string,
  platform: 'android' | 'ios' | undefined,
  positionals: readonly string[] = [],
  requestProgress?: 'command' | 'replay-test',
): DaemonWireRequest {
  return {
    token: 'test-token',
    session: 'default',
    command,
    positionals: [...positionals],
    flags: platform ? { platform } : {},
    meta: {
      requestId: 'req-timeout-route',
      ...(requestProgress ? { requestProgress } : {}),
    },
  };
}

/**
 * A daemon stand-in whose FIRST connection (the RPC) is accepted and never answered (or opens a
 * stalled stream according to `firstResponse`), so the client's own envelope cuts the round trip
 * off, and whose LATER connections — the timeout handler's fresh probe — answer according to
 * `afterFirst`.
 *
 * `connections` counts accepted TCP connections, NOT requests: the probe's whole claim is that it
 * asks on a FRESH connection, so an HTTP request counter — which an RPC kept alive by keep-alive
 * would also advance — would let the probe pass by reusing the timed-out socket. The stand-in only
 * answers `/health` on a connection after the first, so a row that reaches its kept-alive hint is
 * simultaneously proving a fresh connection carried a health request.
 */
type StandInAnswer =
  | 'answer'
  | 'refuse'
  | 'answer-late'
  | 'not-found'
  | 'named-daemon'
  | 'named-proxy'
  | 'foreign-service'
  | 'hold';

type StandInFirstResponse = 'silent' | 'stream-200' | 'stream-500' | 'html-200';

const NAMED_HEALTH_SERVICES: Partial<Record<StandInAnswer, string>> = {
  'named-daemon': 'agent-device-daemon',
  'named-proxy': 'agent-device-proxy',
  'foreign-service': 'web-server',
};

async function startStandIn(
  transport: 'http' | 'socket',
  afterFirst: StandInAnswer,
  firstResponse: StandInFirstResponse = 'silent',
): Promise<{ server: LoopbackServer; port: number; connections: () => number }> {
  let connections = 0;
  // The TCP ordinal lives on the socket the request arrived on, so two requests sharing one
  // socket (keep-alive) count as one connection: the probe's claim is a FRESH connection, and a
  // request counter would advance for an RPC kept alive on the timed-out socket too.
  type OrdinalSocket = { __connectionOrdinal?: number };
  const server: LoopbackServer =
    transport === 'http'
      ? http.createServer((req, res) => {
          const connection = (req.socket as OrdinalSocket).__connectionOrdinal ?? 0;
          if (connection > 1 && afterFirst === 'answer' && req.url === '/health') {
            res.statusCode = 200;
            res.end('{}');
            return;
          }
          // A non-2xx status must still reject `/health` even if the body names a daemon service.
          if (connection > 1 && afterFirst === 'not-found') {
            res.statusCode = 404;
            res.end(JSON.stringify({ service: 'agent-device-daemon' }));
            return;
          }
          // A success that names a service: the contract's daemon/proxy, or a foreign server.
          const service = NAMED_HEALTH_SERVICES[afterFirst];
          if (connection > 1 && service) {
            res.statusCode = 200;
            res.end(JSON.stringify({ service }));
            return;
          }
          // Holds the probe's connection open without an answer.
          if (connection > 1 && afterFirst === 'hold') {
            res.on('error', () => {});
            return;
          }
          if (connection > 1) {
            res.destroy();
            return;
          }
          res.on('error', () => {});
          if (firstResponse === 'stream-200') {
            res.writeHead(200, { 'content-type': 'application/x-ndjson' });
            res.write(
              `${JSON.stringify({
                type: 'progress',
                event: {
                  type: 'command',
                  status: 'progress',
                  message: 'Starting XCTest runner...',
                },
              })}\n`,
            );
            return;
          }
          if (firstResponse === 'stream-500') {
            res.writeHead(500, { 'content-type': 'application/x-ndjson' });
            res.flushHeaders();
            return;
          }
          if (firstResponse === 'html-200') {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.write('<html>');
          }
        })
      : net.createServer((socket) => {
          const connection = ++connections;
          socket.on('error', () => {});
          if (connection === 1) return;
          // `answer-late` is a healthy daemon that misses the first probe and answers the next one.
          if (afterFirst === 'refuse' || (afterFirst === 'answer-late' && connection === 2)) {
            socket.destroy();
            return;
          }
          socket.on('data', () => {
            socket.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: 'probe', result: { ok: true } })}\n`,
            );
          });
        });
  if (transport === 'http') {
    (server as http.Server).on('clientError', (_err, socket) => socket.destroy());
    (server as http.Server).on('connection', (socket) => {
      (socket as OrdinalSocket).__connectionOrdinal = ++connections;
    });
  }
  const port = await listenOnLoopback(server);
  return { server, port, connections: () => connections };
}

async function expectRouteError(run: Promise<unknown>, hintPattern: RegExp): Promise<AppError> {
  let thrown: unknown;
  try {
    await run;
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof AppError, 'the route must reject with a typed AppError');
  assert.match(String(thrown.details?.hint), hintPattern);
  // The regression this suite exists to catch: no host-wide process sweep, whatever the request
  // declared.
  assert.equal(mockRunCmdSync.mock.calls.length, 0);
  // The timeout settles the request and then destroys it, so the transport's `error` event lands
  // AFTER the rejection. A timed-out request must not also be diagnosed as a transport FAILURE —
  // that describes a canceled request as a broken host and buries the timeout's own reason. The
  // destroy surfaces on a later tick, so give it one before reading the record.
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.deepEqual(
    mockEmitDiagnostic.mock.calls
      .map(([entry]) => (entry as { phase?: string })?.phase)
      .filter((phase) => phase === 'daemon_request_socket_error'),
    [],
    'a timeout must not also diagnose a transport failure',
  );
  return thrown;
}

beforeEach(() => {
  mockRunCmdSync.mockReset();
  mockEmitDiagnostic.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await finishRegisteredDaemonFixtures();
});

type RouteRow = Readonly<{
  name: string;
  transport: 'http' | 'socket' | 'remote';
  command: string;
  platform: 'android' | 'ios' | undefined;
  positionals?: readonly string[];
  requestProgress?: 'command' | 'replay-test';
  firstResponse?: StandInFirstResponse;
  afterFirst: StandInAnswer;
  hintPattern: RegExp;
  /** `details.remoteResponseStarted`: set only for a sent remote request. */
  remoteResponseStarted?: boolean;
  /** `details.remoteHealthAnswered`: set only when a sent remote request checked `/health`. */
  remoteHealthAnswered?: boolean;
  // The connections the stand-in must observe: 1 = the RPC only (route never probed),
  // 2 = RPC + the probe that answered, 3 = RPC + a missed probe + the one that answered,
  // 4 = RPC + every probe of the unresponsive verdict.
  connections: 1 | 2 | 3 | 4;
  /** Whether this row's verdict is the reset branch, which clears the daemon's metadata. */
  resets: boolean;
}>;

// The `ios` declarations are deliberate: eligibility never keyed off the declared platform, and
// neither may recovery. The prepare follow-up on the snapshot row is keyed on a declared Apple
// platform — the only Apple evidence this route can back up now that the sweep is gone.
const ROUTE_ROWS: readonly RouteRow[] = [
  {
    name: 'keeps a responsive daemon alive (the motivating #3177 case)',
    transport: 'http',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    afterFirst: 'answer',
    hintPattern: /The timed-out open request was canceled; the daemon was kept alive/,
    connections: 2,
    resets: false,
  },
  {
    name: 'is proven responsive over the socket transport',
    transport: 'socket',
    command: RESET_POLICY_COMMAND,
    platform: undefined,
    afterFirst: 'answer',
    hintPattern: /the daemon was kept alive so the session can still be closed or inspected/,
    connections: 2,
    resets: false,
  },
  {
    // One missed probe is not the verdict: a daemon that answers a later one is healthy.
    name: 'keeps a daemon that misses the first probe and answers a later one',
    transport: 'socket',
    command: RESET_POLICY_COMMAND,
    platform: undefined,
    afterFirst: 'answer-late',
    hintPattern: /the daemon was kept alive so the session can still be closed or inspected/,
    connections: 3,
    resets: false,
  },
  {
    name: 'resets a daemon that answers no probe endpoint',
    transport: 'socket',
    command: RESET_POLICY_COMMAND,
    platform: undefined,
    afterFirst: 'refuse',
    hintPattern: /The daemon did not answer the liveness probes and was reset after the timeout/,
    connections: 4,
    resets: true,
  },
  {
    // `snapshot` declares preserve-daemon: no reset is reachable, so the probe would be pure
    // latency and the route must skip it entirely.
    name: 'skips the probe for a preserve-policy command',
    transport: 'http',
    command: PRESERVE_POLICY_COMMAND,
    platform: 'ios',
    afterFirst: 'answer',
    hintPattern:
      /The timed-out snapshot request was canceled; the daemon was kept alive.*prepare ios-runner/s,
    connections: 1,
    resets: false,
  },
  {
    // `record` declares preserve-daemon (#3199), so a LOCAL timed-out `record stop` reaches the
    // retry hint without the probe ever running: the export the surviving daemon may still be
    // finishing must not lose the runner to a sweep either (#3177 removed the sweep for all
    // commands; this row pins that it is gone for the recorder too, on the real action positional).
    name: 'names the record stop retry without probing a preserve-policy recorder',
    transport: 'socket',
    command: PUBLIC_COMMANDS.record,
    platform: 'ios',
    positionals: ['stop'],
    afterFirst: 'answer',
    hintPattern:
      /^The daemon may still be exporting the recording\. Run agent-device record stop --session default again/,
    connections: 1,
    resets: false,
  },
  {
    // A streamed CLI request that already opened a 2xx progress stream proves both URL and token
    // directly, so the client skips `/health` entirely even if a second connect would fail (#5004).
    name: 'clears the URL and token without probing /health once a remote progress stream started',
    transport: 'remote',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    requestProgress: 'command',
    firstResponse: 'stream-200',
    afterFirst: 'refuse',
    hintPattern:
      /already started answering this request, so its URL and auth token are not the cause.*builds and starts the XCTest runner.*running it again is safe/s,
    remoteResponseStarted: true,
    connections: 1,
    resets: false,
  },
  {
    // A local HTTP stream must never leak remote response flags onto local timeout recovery.
    name: 'leaves local HTTP timeout details free of remote stream flags',
    transport: 'http',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    requestProgress: 'command',
    firstResponse: 'stream-200',
    afterFirst: 'answer',
    hintPattern: /The timed-out open request was canceled; the daemon was kept alive/,
    connections: 2,
    resets: false,
  },
  {
    // Non-2xx progress headers are not proof that the daemon admitted the request.
    name: 'does not treat a non-2xx NDJSON stream as a started remote response',
    transport: 'remote',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    requestProgress: 'command',
    firstResponse: 'stream-500',
    afterFirst: 'refuse',
    hintPattern: /^Verify the remote daemon URL, auth token, and remote host logs\.$/,
    remoteResponseStarted: false,
    remoteHealthAnswered: false,
    connections: 2,
    resets: false,
  },
  {
    // A non-daemon web server at the wrong URL streaming 200 text/html must not clear the URL.
    name: 'does not treat a non-NDJSON 200 response as a started remote progress stream',
    transport: 'remote',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    requestProgress: 'command',
    firstResponse: 'html-200',
    afterFirst: 'not-found',
    hintPattern: /^Verify the remote daemon URL, auth token, and remote host logs\.$/,
    remoteResponseStarted: false,
    remoteHealthAnswered: false,
    connections: 2,
    resets: false,
  },
  {
    // Non-streaming callers (`--json`, MCP, SDK) and unstarted streams fall back to `/health` once.
    name: 'clears the URL and token of a remote daemon whose /health names the daemon service',
    transport: 'remote',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    afterFirst: 'named-daemon',
    hintPattern:
      /still answers \/health, so its URL and auth token are not the cause.*builds and starts the XCTest runner.*running it again is safe/s,
    remoteResponseStarted: false,
    remoteHealthAnswered: true,
    connections: 2,
    resets: false,
  },
  {
    // #5058 forwards client disconnects through the proxy, so proxy and direct share one retry hint.
    name: 'clears the URL and token of a remote proxy whose /health names the proxy service',
    transport: 'remote',
    command: RESET_POLICY_COMMAND,
    platform: 'android',
    afterFirst: 'named-proxy',
    hintPattern: /still answers \/health.*running it again is safe even if the app launched\.$/s,
    remoteResponseStarted: false,
    remoteHealthAnswered: true,
    connections: 2,
    resets: false,
  },
  {
    name: 'keeps the URL and token hint when a /health success names no daemon service',
    transport: 'remote',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    afterFirst: 'answer',
    hintPattern: /^Verify the remote daemon URL, auth token, and remote host logs\.$/,
    remoteResponseStarted: false,
    remoteHealthAnswered: false,
    connections: 2,
    resets: false,
  },
  {
    name: 'keeps the URL and token hint when a /health success names a foreign service',
    transport: 'remote',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    afterFirst: 'foreign-service',
    hintPattern: /^Verify the remote daemon URL, auth token, and remote host logs\.$/,
    remoteResponseStarted: false,
    remoteHealthAnswered: false,
    connections: 2,
    resets: false,
  },
  {
    name: 'keeps the URL and token hint when the remote URL answers /health with no success',
    transport: 'remote',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    afterFirst: 'not-found',
    hintPattern: /^Verify the remote daemon URL, auth token, and remote host logs\.$/,
    remoteResponseStarted: false,
    remoteHealthAnswered: false,
    connections: 2,
    resets: false,
  },
  {
    name: 'keeps the URL and token hint for a remote daemon that no longer answers',
    transport: 'remote',
    command: RESET_POLICY_COMMAND,
    platform: 'ios',
    afterFirst: 'refuse',
    hintPattern: /^Verify the remote daemon URL, auth token, and remote host logs\.$/,
    remoteResponseStarted: false,
    remoteHealthAnswered: false,
    connections: 2,
    resets: false,
  },
];

function standInInfo(row: RouteRow, port: number): DaemonInfo {
  const identity = {
    token: 'test-token',
    pid: process.pid,
    processStartTime: TEST_DAEMON_START_TIME,
  };
  if (row.transport === 'remote') return { ...identity, baseUrl: `http://127.0.0.1:${port}` };
  return row.transport === 'http' ? { ...identity, httpPort: port } : { ...identity, port };
}

for (const row of ROUTE_ROWS) {
  test(`request-timeout route: ${row.name}`, async (t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;
    const daemon = await startStandIn(
      row.transport === 'remote' ? 'http' : row.transport,
      row.afterFirst,
      row.firstResponse,
    );
    // Preserved rows retain seeded metadata. Reset rows acquire a real child-owned registration.
    const statePaths = dummyStatePaths();
    const owned = { pid: process.pid, startTime: TEST_DAEMON_START_TIME };
    if (!row.resets) {
      seedRegistration(statePaths, owned);
      seedProtocolLockDir(statePaths, owned);
    }
    const registered = row.resets
      ? await registeredOwner(statePaths, daemon.port, row.transport === 'http' ? 'http' : 'socket')
      : undefined;
    try {
      const info = registered ?? standInInfo(row, daemon.port);
      const error = await expectRouteError(
        sendRequest(
          info,
          buildRequest(row.command, row.platform, row.positionals, row.requestProgress),
          row.transport === 'remote' ? 'http' : row.transport,
          statePaths,
          TIMEOUT_MS,
          { host: createTestHostEnvironment(), timeoutRecovery: 'retire-unresponsive' },
        ),
        row.hintPattern,
      );
      // The hint is printed as the Next step; a failure that already wrote its log never asks for
      // a --debug rerun.
      assert.equal(/--debug/.test(String(error.details?.hint)), false);
      assert.equal(error.details?.remoteResponseStarted, row.remoteResponseStarted);
      assert.equal(error.details?.remoteHealthAnswered, row.remoteHealthAnswered);
      assert.equal(daemon.connections(), row.connections, 'probe-vs-skip is a route decision');
      assert.equal(
        fs.existsSync(statePaths.infoPath),
        !row.resets,
        row.resets ? 'the reset clears the owned registration' : 'no reset touches metadata',
      );
      assert.equal(
        fs.existsSync(statePaths.lockPath),
        !row.resets,
        'only confirmed retirement releases the owned lock',
      );
    } finally {
      await closeLoopbackServer(daemon.server);
    }
  });
}

test('request-timeout route: a held remote /health answers nothing within the probe bound', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  // The probe only picks the hint, so a daemon that holds `/health` open must cost the caller about
  // one second past the request window, not the full remote health-check window.
  const daemon = await startStandIn('http', 'hold');
  const startedAt = performance.now();
  try {
    const error = await expectRouteError(
      sendRequest(
        { token: 'test-token', pid: process.pid, baseUrl: `http://127.0.0.1:${daemon.port}` },
        buildRequest(RESET_POLICY_COMMAND, 'ios'),
        'http',
        dummyStatePaths(),
        TIMEOUT_MS,
        { host: createTestHostEnvironment() },
      ),
      /^Verify the remote daemon URL, auth token, and remote host logs\.$/,
    );
    assert.equal(error.details?.remoteResponseStarted, false);
    assert.equal(error.details?.remoteHealthAnswered, false);
    assert.ok(performance.now() - startedAt < 2_000, 'the probe stays within its 1 s bound');
  } finally {
    (daemon.server as http.Server).closeAllConnections();
    await closeLoopbackServer(daemon.server);
  }
});

test('request-timeout route: a remote request that never left the client does not ask /health again', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  // The RPC is refused as an instance change, and the retry's own `/health` read hangs until the
  // budget ends, so the timeout lands before the request was resent. A later `/health` would
  // answer, but nothing reached the daemon, so it cannot clear the token or promise a cancel. The
  // window is wide enough that the 409 always lands before it, so the timeout is the retry's.
  const windowMs = 500;
  let healthReads = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/rpc') {
      res.writeHead(409, { [DAEMON_HTTP_INSTANCE_MISMATCH_HEADER]: 'true' });
      res.end();
      return;
    }
    healthReads += 1;
    if (healthReads === 1) return;
    res.statusCode = 200;
    res.end(JSON.stringify({ service: 'agent-device-daemon' }));
  });
  const port = await listenOnLoopback(server);
  try {
    const error = await expectRouteError(
      sendRequest(
        { token: 'test-token', pid: process.pid, baseUrl: `http://127.0.0.1:${port}` },
        buildRequest(RESET_POLICY_COMMAND, 'ios'),
        'http',
        dummyStatePaths(),
        windowMs,
        { host: createTestHostEnvironment() },
      ),
      /^Verify the remote daemon URL, auth token, and remote host logs\.$/,
    );
    assert.equal(error.details?.daemonRequestSent, false);
    assert.equal(error.details?.remoteResponseStarted, undefined);
    assert.equal(error.details?.remoteHealthAnswered, undefined);
    assert.equal(healthReads, 1, 'no post-timeout /health probe runs for an unsent request');
  } finally {
    server.closeAllConnections();
    await closeLoopbackServer(server);
  }
});

test('request-timeout route: a reset never deletes a registration a replacement daemon published', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  // The probe window is exactly when another client can start a replacement daemon and publish
  // ITS record (#3177 review, on top of #3125's fence). The timed-out request's info still names
  // the wedged pid, so the reset must read the record before clearing it: here it names a
  // different owner, and deleting it would orphan the live replacement — the same class of
  // host-scoped damage this PR removes everywhere else.
  const daemon = await startStandIn('socket', 'refuse');
  const statePaths = dummyStatePaths();
  seedRegistration(statePaths, { pid: REPLACEMENT_DAEMON_PID, startTime: 'replacement-start' });
  seedProtocolLockDir(statePaths, { pid: process.pid, startTime: TEST_DAEMON_START_TIME });
  try {
    await expectRouteError(
      sendRequest(
        {
          port: daemon.port,
          token: 'test-token',
          pid: process.pid,
          processStartTime: TEST_DAEMON_START_TIME,
        },
        buildRequest(RESET_POLICY_COMMAND, undefined),
        'socket',
        statePaths,
        TIMEOUT_MS,
        { host: createTestHostEnvironment(), timeoutRecovery: 'retire-unresponsive' },
      ),
      /The daemon could not be safely retired/,
    );
    assert.ok(
      fs.existsSync(statePaths.infoPath),
      'the replacement keeps the registration it published',
    );
    assert.equal(
      JSON.parse(fs.readFileSync(statePaths.infoPath, 'utf8')).pid,
      REPLACEMENT_DAEMON_PID,
    );
  } finally {
    await closeLoopbackServer(daemon.server);
  }
});

test('a refused timeout fallback preserves the timeout without an unhandled rejection', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  // The reset branch's fallback: a SIGKILL the kernel refuses goes through the confirmed-retirement
  // path (#3126), and a retirement that cannot confirm the daemon's exit must surface as the
  // timeout the caller already has — not as an unhandled rejection and not as a different error.
  // The stand-in refuses the probe's fresh connection, so this row really does reach the reset.
  const daemon = await startStandIn('socket', 'refuse');
  const paths = dummyStatePaths();
  const info = await registeredOwner(paths, daemon.port, 'socket');
  const actualKill = process.kill.bind(process);
  const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === info.pid && signal !== 0)
      throw Object.assign(new Error('refused'), { code: 'EPERM' });
    return actualKill(pid, signal);
  });
  try {
    await assert.rejects(
      sendRequest(
        info,
        buildRequest(RESET_POLICY_COMMAND, undefined),
        'socket',
        paths,
        TIMEOUT_MS,
        { host: createTestHostEnvironment(), timeoutRecovery: 'retire-unresponsive' },
      ),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.reason, 'daemon_transport_timeout');
        return true;
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(killSpy.mock.calls.some(([pid, signal]) => pid === info.pid && signal === 'SIGKILL'));
    assert.ok(fs.existsSync(paths.infoPath));
    assert.ok(fs.existsSync(paths.lockPath));
  } finally {
    await closeLoopbackServer(daemon.server);
  }
});

test('request-timeout route: an attach client leaves a daemon that answers no probe running', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  // The same wedged daemon the reset row retires. An attach client does not own it, so the probe
  // still tells the caller what it found, and nothing is signaled or deleted.
  const daemon = await startStandIn('socket', 'refuse');
  const paths = dummyStatePaths();
  const info = await registeredOwner(paths, daemon.port, 'socket');
  try {
    await expectRouteError(
      sendRequest(
        info,
        buildRequest(RESET_POLICY_COMMAND, undefined),
        'socket',
        paths,
        TIMEOUT_MS,
        { host: createTestHostEnvironment(), timeoutRecovery: 'none' },
      ),
      /did not answer the liveness probes.*does not retire a daemon it did not start.*agent-device daemon stop/s,
    );
    assert.equal(
      daemon.connections(),
      4,
      'every probe still asks, so the hint can say what it found',
    );
    assert.equal(isProcessAlive(info.pid), true);
    assert.ok(fs.existsSync(paths.infoPath));
    assert.ok(fs.existsSync(paths.lockPath));
  } finally {
    await closeLoopbackServer(daemon.server);
  }
});

// A sandboxed client whose RPC times out AND whose probe connect the host refused holds no evidence
// about the daemon, so the timeout's own hint must not claim its session survived. The refusal is the
// finding worth reporting: it replaces the timeout's reason and carries the shared host-access hint.
// EPERM and EACCES cannot be produced by a stand-in server, so the probe seam answers with the refusal
// this client's host really gave it.
test('a timeout whose liveness probe the host refused reports the refusal, not a kept-alive session', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  const daemon = await startStandIn('socket', 'refuse');
  const paths = dummyStatePaths();
  const info = await registeredOwner(paths, daemon.port, 'socket');
  const liveness = await import('../daemon-client-liveness-probe.ts');
  vi.spyOn(liveness, 'answersLivenessProbe').mockResolvedValue({
    reachable: false,
    denial: { errno: 'EPERM', transport: 'socket', port: daemon.port },
  });
  try {
    const error = await expectRouteError(
      sendRequest(
        info,
        buildRequest(RESET_POLICY_COMMAND, undefined),
        'socket',
        paths,
        TIMEOUT_MS,
        { host: createTestHostEnvironment() },
      ),
      /sandbox around this command/,
    );

    assert.equal(error.details?.reason, 'daemon-connect-denied');
    assert.equal(error.details?.errno, 'EPERM');
    assert.equal(error.details?.port, daemon.port);
    // The refusal replaces the timeout's REASON, not its facts: this request had already been written,
    // so the error still says the daemon may have run it. Without `daemonRequestSent` the disclosure
    // seam would call a request that dispatched `no`, and a retrying caller would run it twice.
    assert.equal(error.details?.daemonRequestSent, true);
    assert.equal(error.details?.dispatched, 'unknown');
    assert.ok(
      !/kept alive|survive/i.test(String(error.details?.hint)),
      'the hint claims no session this client could not have reached',
    );
    assert.equal(isProcessAlive(info.pid), true, 'a refused probe authorizes no signal');
    assert.ok(fs.existsSync(paths.infoPath), 'the registration is left in place');
    assert.ok(fs.existsSync(paths.lockPath), 'the lock is left in place');
  } finally {
    await closeLoopbackServer(daemon.server);
  }
});

test('request-timeout route: the reset acts on the resolved state paths, not the request flags', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;
  // Path resolution happens upstream of `sendRequest`, which receives the state paths the caller
  // resolved. The reset must clear THAT registration and leave every other state dir alone — even
  // one a request flag names, which this route never reads. (Moved from daemon-client-lifecycle
  // coverage, where the timeout route lived before #3177 scoped it.)
  const daemon = await startStandIn('http', 'refuse');
  const resolvedPaths = dummyStatePaths();
  const requestFlagPaths = dummyStatePaths();
  const info = await registeredOwner(resolvedPaths, daemon.port, 'http');
  seedRegistration(requestFlagPaths, { pid: REPLACEMENT_DAEMON_PID, startTime: 'other-owner' });
  seedProtocolLockDir(requestFlagPaths, { pid: REPLACEMENT_DAEMON_PID, startTime: 'other-owner' });
  try {
    await expectRouteError(
      sendRequest(
        info,
        {
          ...buildRequest(RESET_POLICY_COMMAND, undefined),
          flags: { stateDir: requestFlagPaths.baseDir },
        },
        'http',
        resolvedPaths,
        TIMEOUT_MS,
        { host: createTestHostEnvironment(), timeoutRecovery: 'retire-unresponsive' },
      ),
      /The daemon did not answer the liveness probes and was reset after the timeout/,
    );
    assert.ok(!fs.existsSync(resolvedPaths.infoPath), 'the resolved registration is cleared');
    assert.ok(fs.existsSync(requestFlagPaths.infoPath), 'the flag-named state dir is untouched');
    assert.ok(fs.existsSync(requestFlagPaths.lockPath), 'the flag-named lock is untouched');
  } finally {
    await closeLoopbackServer(daemon.server);
  }
});
