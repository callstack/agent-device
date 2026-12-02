import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOwnedProcessRecordStore } from '@agent-device/host-kit/process';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import { AppError } from '@agent-device/kernel/errors';
import { setTimeout as delay } from 'node:timers/promises';
import {
  cleanupManagedAgentBrowserOrphans,
  createAgentBrowserWebProvider,
  setupManagedAgentBrowser,
} from '@agent-device/platform-web';
import {
  getManagedAgentBrowserStatus,
  runManagedAgentBrowser,
} from '../../src/agent-browser-tool.ts';

test(
  'live web confinement blocks host-local egress after a public navigation',
  {
    skip: process.env.AGENT_DEVICE_WEB_E2E === '1' ? false : 'Set AGENT_DEVICE_WEB_E2E=1.',
  },
  () => {
    const runtime = createRuntimeStateHandle();
    return runtime.run(() => runConfinementSmoke(runtime));
  },
);

async function runConfinementSmoke(runtime: ReturnType<typeof createRuntimeStateHandle>) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-device-web-confinement-'));
  const host = { env: { ...process.env, AGENT_DEVICE_STATE_DIR: stateDir }, cwd: process.cwd() };
  let arrivals = 0;
  const server = http.createServer((_request, response) => {
    arrivals += 1;
    response.end('host-local control');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const privateUrl = `http://127.0.0.1:${address.port}/private`;
  const probes = await Promise.all(
    ['image', 'fetch', 'websocket', 'worker', 'ws'].map(async (name) => {
      let hits = 0;
      const listener = net.createServer((socket) => {
        hits += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
      const bound = listener.address();
      assert.ok(bound && typeof bound !== 'string');
      return {
        name,
        port: bound.port,
        hits: () => hits,
        reset: () => {
          hits = 0;
        },
        listener,
      };
    }),
  );
  let udpHits = 0;
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => {
    udpHits += 1;
  });
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve));
  const udpAddress = udp.address();
  assert.ok(typeof udpAddress !== 'string');
  const local = await createAgentBrowserWebProvider({ host, stateDir, session: 'local-control' });
  const sessionsDir = path.join(stateDir, 'sessions');
  const ownedProcessRecords = createOwnedProcessRecordStore({
    stateDir,
    sessionsDir,
    resolveSessionDir: (name) => path.join(sessionsDir, name),
  });
  const confined = await createAgentBrowserWebProvider({
    host,
    stateDir,
    session: 'remote-confined',
    publicNetworkOnly: true,
    ownedProcessRecords,
  });
  let runtimeDisposed = false;
  try {
    if (process.platform === 'win32') {
      await assert.rejects(
        () => confined.open('https://example.com'),
        (error: unknown) =>
          error instanceof AppError && error.details?.reason === 'remote_web_browser_unconfined',
      );
      assert.equal(arrivals, 0, 'unsupported Windows confinement must never reach the host');
      return;
    }
    await setupManagedAgentBrowser({ host, stateDir });
    await local.open(privateUrl);
    assert.ok(arrivals > 0, 'unconfined Chromium must reach the host-local control');
    await local.open('https://example.com');
    await runBrowserNetworkProbes(host, stateDir, 'local-control', probes, udpAddress.port);
    for (
      let attempt = 0;
      attempt < 20 && (probes.some((probe) => probe.hits() === 0) || udpHits === 0);
      attempt += 1
    ) {
      await delay(250);
    }
    for (const probe of probes)
      assert.ok(probe.hits() > 0, `${probe.name} must reach its host listener`);
    assert.ok(udpHits > 0, 'unconfined WebRTC must send STUN to the host listener');
    await schedulePageNavigation(host, stateDir, 'local-control', privateUrl);
    await delay(750);
    assert.ok(arrivals > 1, 'unconfined public page must navigate to the host listener');
    await local.close();
    arrivals = 0;
    for (const probe of probes) probe.reset();
    udpHits = 0;

    await confined.open('https://example.com');
    assert.ok((await confined.snapshot()).nodes.length > 0, 'public navigation must work');
    await runBrowserNetworkProbes(host, stateDir, 'remote-confined', probes, udpAddress.port, true);
    await delay(2_000);
    for (const probe of probes) assert.equal(probe.hits(), 0, `${probe.name} bypassed the proxy`);
    assert.equal(udpHits, 0, 'WebRTC bypassed the proxy with direct STUN UDP');
    await schedulePageNavigation(host, stateDir, 'remote-confined', privateUrl, true);
    await delay(750);
    assert.equal(arrivals, 0, 'confined public page must not navigate to the host listener');
    await assert.rejects(
      () => confined.open(privateUrl),
      (error: unknown) => error instanceof AppError && error.code === 'COMMAND_FAILED',
    );
    assert.equal(arrivals, 0, 'confined Chromium must not reach the host-local listener');

    await confined.open('https://example.com');
    const afterProxyDeath = await runManagedAgentBrowser(
      [
        'eval',
        `setTimeout(() => fetch('https://127.0.0.1:${probes.find((probe) => probe.name === 'fetch')!.port}/after-proxy-death').catch(() => {}), 1000)`,
        '--json',
        '--session',
        'remote-confined',
      ],
      { host, stateDir, session: 'remote-confined', publicNetworkOnly: true, timeoutMs: 10_000 },
    );
    assert.equal(afterProxyDeath.exitCode, 0);
    runtime.dispose();
    runtimeDisposed = true;
    await delay(1_500);
    assert.equal(
      probes.find((probe) => probe.name === 'fetch')!.hits(),
      0,
      'Chromium must not bypass a dead proxy',
    );
    await assert.rejects(() => confined.snapshot());
  } finally {
    if (!runtimeDisposed) await confined.close().catch(() => undefined);
    await local.close().catch(() => undefined);
    runtime.dispose();
    try {
      await cleanupManagedAgentBrowserOrphans(
        getManagedAgentBrowserStatus({ host, stateDir }),
        'daemon-startup',
        { env: host.env, ownedProcessRecords },
      );
    } finally {
      udp.close();
      await Promise.all(
        probes.map(
          (probe) => new Promise<void>((resolve) => probe.listener.close(() => resolve())),
        ),
      );
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
}

async function runBrowserNetworkProbes(
  host: { env: NodeJS.ProcessEnv; cwd: string },
  stateDir: string,
  session: string,
  probes: readonly { name: string; port: number }[],
  udpPort: number,
  publicNetworkOnly?: true,
): Promise<void> {
  const port = (name: string) => probes.find((probe) => probe.name === name)!.port;
  const script = `(async () => {
    const image = new Image();
    image.src = 'https://127.0.0.1:${port('image')}/image';
    document.body.appendChild(image);
    fetch('https://127.0.0.1:${port('fetch')}/fetch').catch(() => {});
    new WebSocket('wss://127.0.0.1:${port('websocket')}/socket');
    new WebSocket('ws://127.0.0.1:${port('ws')}/socket');
    const worker = "importScripts('https://127.0.0.1:${port('worker')}/worker')";
    new Worker(URL.createObjectURL(new Blob([worker], { type: 'text/javascript' })));
    const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${udpPort}' }] });
    peer.createDataChannel('probe');
    await peer.setLocalDescription(await peer.createOffer());
    setTimeout(() => peer.close(), 1500);
    return 'started';
  })()`;
  const result = await runManagedAgentBrowser(['eval', script, '--json', '--session', session], {
    host,
    stateDir,
    session,
    ...(publicNetworkOnly ? { publicNetworkOnly } : {}),
    timeoutMs: 10_000,
    allowFailure: true,
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).success, true);
}

async function schedulePageNavigation(
  host: { env: NodeJS.ProcessEnv; cwd: string },
  stateDir: string,
  session: string,
  url: string,
  publicNetworkOnly?: true,
): Promise<void> {
  const result = await runManagedAgentBrowser(
    [
      'eval',
      `setTimeout(() => location.assign('${url}'), 500); 'scheduled'`,
      '--json',
      '--session',
      session,
    ],
    {
      host,
      stateDir,
      session,
      ...(publicNetworkOnly ? { publicNetworkOnly } : {}),
      timeoutMs: 10_000,
    },
  );
  assert.equal(result.exitCode, 0);
}
