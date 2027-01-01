import { execFile, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { mkdtempForTest } from '@agent-device/test-kit';
import { isProviderInstanceEndedError, LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import type {
  HarmonyProviderBinding,
  HarmonyServerEndpoint,
} from '@agent-device/contracts/platform-plugin';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { hostedAttachment } from './client.ts';
import { harmonyRegistration } from './harmony.ts';
import { lease as adbLease } from './__tests__/runtime-fixtures.ts';

vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return { ...crypto, randomInt: vi.fn(crypto.randomInt) };
});

const leasePath = '/v2/leases/a0000000-0000-4000-8000-000000000001/hdc';
const token = 'adc_lease.hdc.phone';
const data = {
  target: 'mobile',
  apiUrl: 'https://adc.test',
  hdcWebSocketUrl: 'wss://adc.test' + leasePath,
};
const lease = { ...adbLease, backend: 'harmonyos-instance' as const };
const scope = { leaseProvider: 'adc', leaseId: lease.leaseId };
const unix = it.skipIf(process.platform === 'win32');

/**
 * HDC as far as the lease uses it: a loopback server that exits when its port is taken, dials the
 * target of `tconn`, sends it one frame and lists it while the connection lives.
 */
const FAKE_HDC = `
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const [host, port] = args[args.indexOf('-s') + 1].split(':');
if (args[0] === '-m') {
  const starts = path.join(__dirname, 'starts');
  const attempt = fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').split('\\n').length + 1 : 1;
  fs.appendFileSync(starts, attempt === 1 ? port : '\\n' + port);
  if (attempt <= Number(process.env.TAKEN_PORTS ?? 0)) process.exit(0);
  fs.writeFileSync(path.join(process.env.TMPDIR, 'server.pid'), String(process.pid));
  let target = '';
  net.createServer((client) => client.once('data', (line) => {
    const [command, key] = JSON.parse(line);
    if (command !== 'tconn') return client.end(target && target + '\\tTCP\\tConnected\\tlocalhost');
    const [address, relay] = key.split(':');
    const device = net.createConnection(Number(relay), address, () => device.write('HDC bytes'));
    device.once('data', (bytes) => {
      fs.writeFileSync(path.join(__dirname, 'echo'), bytes);
      target = key;
    });
    device.on('error', () => {});
    device.on('close', () => (target = ''));
    client.end();
  })).listen(Number(port), host);
} else {
  const client = net.createConnection(Number(port), host, () => client.write(JSON.stringify(args.slice(3))));
  client.pipe(process.stdout);
}
`;

async function phone(options: { takenPorts?: number; refusals?: number } = {}) {
  const tools = await mkdtempForTest('adc-hdc-');
  const script = path.join(tools, 'hdc.cjs');
  await writeFile(script, FAKE_HDC);
  let refusals = options.refusals ?? 0;
  const refused: { directory: string; pid: number }[] = [];
  async function server() {
    const { directory } = endpoint();
    const pid = Number(await readFile(path.join(directory, 'server.pid'), 'utf8'));
    return { directory, pid };
  }
  const upstream = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (_info, done) => {
      if (refusals-- <= 0) return done(true);
      void server().then((current) => {
        refused.push(current);
        done(false, 403);
      });
    },
  });
  await once(upstream, 'listening');
  const authorized: (string | undefined)[] = [];
  upstream.on('connection', (ws, request) => {
    authorized.push(request.headers.authorization);
    ws.on('message', (message) => ws.send(message));
  });
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Missing relay address');
  const url = new URL(`ws://127.0.0.1:${address.port}${leasePath}`);
  const run = promisify(execFile);
  let endpoint!: () => HarmonyServerEndpoint;
  const close = vi.fn(async () => {});
  const getInteractor = vi.fn<HarmonyProviderBinding['getInteractor']>();
  const loadRuntime = vi.fn<HarmonyProviderBinding['loadRuntime']>();
  const registration = await harmonyRegistration({ url, token }, async (current) => {
    endpoint = current;
    return {
      async serverCommand() {
        const { port, directory } = endpoint();
        const env = { TMPDIR: directory, TAKEN_PORTS: String(options.takenPorts ?? 0) };
        return {
          executable: process.execPath,
          args: [script, '-m', '-s', '127.0.0.1:' + port],
          env,
        };
      },
      async launch(args, { signal }) {
        const server = '127.0.0.1:' + endpoint().port;
        return await run(process.execPath, [script, '-p', '-s', server, ...args], { signal });
      },
      getInteractor,
      loadRuntime,
      close,
    };
  });
  return {
    ...registration,
    upstream,
    authorized,
    binding: { getInteractor, loadRuntime, close },
    async echoed() {
      return await readFile(path.join(tools, 'echo'), 'utf8');
    },
    async starts() {
      const ports = await readFile(path.join(tools, 'starts'), 'utf8');
      return ports.split('\n');
    },
    server,
    refused,
    endpoint: () => endpoint(),
    async stop() {
      await registration.runtime.shutdown();
      await registration.dispose();
      for (const ws of upstream.clients) ws.terminate();
      upstream.close();
    },
  };
}

function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function expectGone({ pid, directory }: { pid: number; directory: string }) {
  await vi.waitFor(() => {
    expect(running(pid)).toBe(false);
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(directory + '-closed')).toBe(false);
  }, 5000);
}

it('binds only the mobile HDC endpoint on the lease origin', () => {
  const attachment = { token, platform: 'harmonyos', data };
  const attached = hostedAttachment(attachment);
  expect(attached.credentials.access.url.pathname).toBe(leasePath);
  for (const bad of [
    { ...attachment, token: 'adc_lease.adb.phone' },
    { ...attachment, platform: 'android' },
    { ...attachment, data: { ...data, target: 'tv' } },
    { ...attachment, data: { ...data, adbWebSocketUrl: data.hdcWebSocketUrl } },
    { ...attachment, data: { ...data, apiUrl: 'https://different.test' } },
  ]) {
    expect(() => hostedAttachment(bad)).toThrow('Invalid ADC attachment');
  }
});

unix('scopes the leased phone to its lease and removes its private server on release', async () => {
  const oh = await phone();
  const { runtime, platformModule, binding } = oh;
  try {
    expect(await runtime.leaseLifecycle.allocate!(adbLease)).toBeUndefined();
    const allocated = await runtime.leaseLifecycle.allocate!(lease);
    const inventory = await runtime.deviceInventoryProvider(scope);
    const device = inventory?.[0];
    if (!device) throw new Error('No leased device');
    expect(allocated?.device).toEqual(device);
    expect(device).toMatchObject({ platform: 'harmonyos', target: 'mobile', booted: true });
    expect(oh.authorized).toEqual(['Bearer ' + token]);
    expect(await oh.echoed()).toBe('HDC bytes');
    const foreign = { ...device, id: 'foreign' };
    expect(runtime.ownsDevice(device)).toBe(true);
    expect(runtime.ownsDevice(foreign)).toBe(false);
    expect(await runtime.deviceInventoryProvider({ ...scope, leaseId: 'other' })).toEqual([]);
    expect(await runtime.deviceInventoryProvider({ ...scope, leaseProvider: 'other' })).toBeNull();
    expect(await runtime.deviceInventoryProvider({ ...scope, platform: 'android' })).toEqual([]);
    runtime.getInteractor(foreign);
    runtime.getInteractor(device);
    expect(binding.getInteractor).toHaveBeenCalledExactlyOnceWith(device, undefined);
    await platformModule.loadRuntime({} as PlatformRuntimeHost);
    expect(binding.loadRuntime).toHaveBeenCalledWith(
      expect.anything(),
      platformModule.owner,
      runtime.ownsDevice,
    );
    const server = await oh.server();
    expect(running(server.pid)).toBe(true);
    const release = await runtime.leaseLifecycle.release!(lease);
    expect(release).toEqual({ release: 'confirmed' });
    expect(runtime.ownsDevice(device)).toBe(false);
    await expectGone(server);
    expect(oh.endpoint).toThrow('ADC lease is closed.');
  } finally {
    await oh.stop();
  }
  expect(binding.close).toHaveBeenCalledOnce();
});

unix('ends the lease and its private server when the connection drops', async () => {
  const oh = await phone();
  const { runtime } = oh;
  try {
    await runtime.leaseLifecycle.allocate!(lease);
    const [device] = (await runtime.deviceInventoryProvider(scope)) ?? [];
    if (!device) throw new Error('No leased device');
    const server = await oh.server();
    for (const ws of oh.upstream.clients) ws.terminate();
    // No heartbeat or command runs here: the drop alone must clean up.
    await expectGone(server);
    expect(await runtime.deviceInventoryProvider(scope)).toEqual([]);
    expect(() => runtime.getInteractor(device)).toThrow(
      expect.objectContaining({
        details: { reason: LEASE_REASONS.connectionClosed.reason },
      }),
    );
    const heartbeat = await runtime.leaseLifecycle.heartbeat!(lease).catch(
      (error: unknown) => error,
    );
    expect(isProviderInstanceEndedError(heartbeat)).toBe(true);
    const release = await runtime.leaseLifecycle.release!(lease);
    expect(release).toEqual({ release: 'confirmed' });
  } finally {
    await oh.stop();
  }
});

unix('ends the lease when the connection stops answering without a close frame', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const oh = await phone();
  try {
    await oh.runtime.leaseLifecycle.allocate!(lease);
    const server = await oh.server();
    for (const ws of oh.upstream.clients) ws.pause();
    for (let probe = 0; probe < 7; probe += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      vi.advanceTimersByTime(5000);
    }
    await expectGone(server);
    expect(oh.authorized).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    await oh.stop();
  }
});

unix('starts HDC again on a new port when its port is taken', async () => {
  const oh = await phone({ takenPorts: 1 });
  try {
    await oh.runtime.leaseLifecycle.allocate!(lease);
    const [taken, bound, ...others] = await oh.starts();
    expect(others).toEqual([]);
    expect(bound).not.toBe(taken);
    // A relay listens above this range, so a readiness probe never reaches one.
    for (const port of [taken, bound]) expect(Number(port)).toBeLessThan(32_768);
    expect(oh.endpoint().port).toBe(Number(bound));
  } finally {
    await oh.stop();
  }
});

unix('draws another port when a server already listens on the first one', async () => {
  const connected = vi.fn();
  const occupant = createServer(connected).listen(0, '127.0.0.1');
  await once(occupant, 'listening');
  const { port } = occupant.address() as AddressInfo;
  vi.mocked(randomInt).mockImplementationOnce(() => port);
  const oh = await phone();
  try {
    await oh.runtime.leaseLifecycle.allocate!(lease);
    const starts = await oh.starts();
    expect(starts).toHaveLength(1);
    expect(starts).not.toContain(String(port));
    expect(connected).not.toHaveBeenCalled();
  } finally {
    await oh.stop();
    occupant.close();
  }
});

unix('connects again after the phone refuses the first connection', async () => {
  const oh = await phone({ refusals: 1 });
  try {
    await oh.runtime.leaseLifecycle.allocate!(lease);
    expect(await oh.starts()).toHaveLength(2);
    expect(oh.authorized).toEqual(['Bearer ' + token]);
    expect(oh.refused).toHaveLength(1);
    await expectGone(oh.refused[0]!);
  } finally {
    await oh.stop();
  }
});

unix('gives up after three ports and leaves no connection to the phone', async () => {
  const oh = await phone({ takenPorts: 3 });
  try {
    const pending = oh.runtime.leaseLifecycle.allocate!(lease);
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    expect(await oh.starts()).toHaveLength(3);
    expect(oh.authorized).toEqual([]);
  } finally {
    await oh.stop();
  }
});

unix('stops the private server and removes its directory when the daemon is killed', async () => {
  const root = await mkdtempForTest('adc-killed-daemon-');
  const directory = path.join(root, 'server');
  await mkdir(directory);
  const script = path.join(root, 'hdc.cjs');
  await writeFile(script, FAKE_HDC);
  const supervisor = new URL('./device-server.mjs', import.meta.url).pathname;
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = String((probe.address() as AddressInfo).port);
  probe.close();
  const args = [process.execPath, directory, port, script, '-m', '-s', '127.0.0.1:' + port];
  const daemon = spawn(
    process.execPath,
    [
      '-e',
      `const child = require('node:child_process').fork(${JSON.stringify(supervisor)}, ${JSON.stringify(args)}, { detached: true, env: { TMPDIR: ${JSON.stringify(directory)} } });
      child.once('message', (message) => console.log(message));`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const [ready] = await once(daemon.stdout, 'data');
  expect(String(ready).trim()).toBe('ready');
  const pid = Number(await readFile(path.join(directory, 'server.pid'), 'utf8'));
  expect(running(pid)).toBe(true);
  daemon.kill('SIGKILL');
  await expectGone({ pid, directory });
});
