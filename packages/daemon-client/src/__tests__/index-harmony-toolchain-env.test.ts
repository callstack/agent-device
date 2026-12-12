import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { readProcessStartTime } from '@agent-device/host-kit/process';
import { readVersion } from '@agent-device/host-kit/version';
import { sendToDaemon } from '../index.ts';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { currentDaemonCodeSignature } from './code-signature-fixture.ts';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';

const ROOTS = {
  HDC_SDK_PATH: '/toolchains',
  DEVECO_SDK_HOME: '/deveco/sdk',
  HARMONYOS_COMMAND_LINE_TOOLS: '/command-line-tools',
} as const;

/**
 * The wire half of #5374: a HarmonyOS root is a path on this host, so a client that exports one
 * after the daemon started has no route to hand it to that daemon. Only the Apple developer dir is
 * forwarded, so an exported root stays local on both the socket and the HTTP route. That is the
 * rule the shared `hdc`-missing hint states, and the reason it sends the caller to a restart rather
 * than to a re-export.
 */
test(
  'sendToDaemon carries no HarmonyOS toolchain root on the local or remote route',
  { concurrent: false },
  async (t) => {
    if (await skipWhenLoopbackUnavailable(t)) return;
    const saved = {
      baseUrl: process.env.AGENT_DEVICE_DAEMON_BASE_URL,
      authToken: process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN,
      roots: Object.fromEntries(Object.keys(ROOTS).map((name) => [name, process.env[name]])),
    };
    for (const [name, value] of Object.entries(ROOTS)) process.env[name] = value;
    delete process.env.AGENT_DEVICE_DAEMON_BASE_URL;
    delete process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
    const stateDir = mkdtempForTestSync('agent-device-harmony-toolchain-env-');
    let localMeta: Record<string, unknown> | undefined;
    const socketDaemon = net.createServer((socket) => {
      socket.setEncoding('utf8');
      let body = '';
      socket.on('data', (chunk) => {
        body += chunk;
        if (!body.includes('\n')) return;
        const request: { meta?: Record<string, unknown> } = JSON.parse(body.trim());
        localMeta = request.meta;
        socket.end(`${JSON.stringify({ ok: true, data: {} })}\n`);
      });
    });
    let remoteMeta: Record<string, unknown> | undefined;
    const remoteDaemon = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        if (req.method === 'GET') {
          res.end();
          return;
        }
        const rpc: { id: string; params: { meta?: Record<string, unknown> } } = JSON.parse(body);
        remoteMeta = rpc.params.meta;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { ok: true, data: {} } }));
      });
    });

    try {
      writeDaemonInfo(stateDir, await listenOnLoopback(socketDaemon));
      await sendToDaemon({
        session: 'default',
        command: 'devices',
        positionals: [],
        flags: { stateDir, daemonTransport: 'socket', platform: 'harmonyos' },
        meta: { requestId: 'req-harmony-roots-local' },
      });

      process.env.AGENT_DEVICE_DAEMON_BASE_URL = `http://127.0.0.1:${await listenOnLoopback(remoteDaemon)}`;
      process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN = 'remote-secret';
      await sendToDaemon({
        session: 'default',
        command: 'devices',
        positionals: [],
        flags: { platform: 'harmonyos' },
        meta: { requestId: 'req-harmony-roots-remote' },
      });
    } finally {
      await closeLoopbackServer(socketDaemon);
      await closeLoopbackServer(remoteDaemon);
      fs.rmSync(stateDir, { recursive: true, force: true });
      for (const [name, value] of Object.entries(saved.roots)) restoreEnv(name, value);
      restoreEnv('AGENT_DEVICE_DAEMON_BASE_URL', saved.baseUrl);
      restoreEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', saved.authToken);
    }

    // The exported roots are named nowhere on either request, so the daemon answers from its own
    // startup environment no matter what this shell exports.
    for (const meta of [localMeta, remoteMeta]) {
      assert.ok(meta, 'the daemon received the request');
      for (const name of Object.keys(ROOTS)) assert.equal(meta[name], undefined, name);
      assert.equal(nestedRootMeta(meta), undefined);
    }
  },
);

/** A root is not allowed to reach the daemon nested under another meta field either. */
function nestedRootMeta(meta: Record<string, unknown>): string | undefined {
  for (const value of Object.values(meta)) {
    if (typeof value !== 'object' || value === null) continue;
    const nested = Object.entries(value as Record<string, unknown>).find(
      ([name, entry]) => name in ROOTS && entry === ROOTS[name as keyof typeof ROOTS],
    );
    if (nested) return nested[0];
  }
  return undefined;
}

function writeDaemonInfo(stateDir: string, port: number): void {
  const paths = resolveDaemonPaths(stateDir);
  fs.mkdirSync(paths.baseDir, { recursive: true });
  fs.writeFileSync(
    paths.infoPath,
    `${JSON.stringify({
      port,
      transport: 'socket',
      token: 'local-secret',
      pid: process.pid,
      version: readVersion(),
      codeSignature: currentDaemonCodeSignature(),
      processStartTime: readProcessStartTime(process.pid) ?? undefined,
    })}\n`,
    'utf8',
  );
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
