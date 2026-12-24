import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { hostedAttachment } from './client.ts';
import { isProviderInstanceEndedError } from '@agent-device/contracts/lease-scope';
import type { HarmonyProviderBinding } from '@agent-device/contracts/platform-plugin';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { harmonyRegistration } from './harmony.ts';
import { lease } from './__tests__/runtime-fixtures.ts';

const path = '/v2/leases/a0000000-0000-4000-8000-000000000001/hdc';
const token = 'adc_lease.hdc.phone';
const data = {
  target: 'mobile',
  apiUrl: 'https://adc.test',
  hdcWebSocketUrl: 'wss://adc.test' + path,
};

it('binds only the mobile HDC endpoint on the lease origin', () => {
  const attachment = { token, platform: 'harmonyos', data };
  const attached = hostedAttachment(attachment);
  expect(attached.credentials.access.url.pathname).toBe(path);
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

it('reports a dropped HDC transport as an ended lease and stops only the private server', async () => {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(upstream, 'listening');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Missing relay address');
  const url = new URL('ws://127.0.0.1:' + address.port + path);
  let auth: string | undefined;
  upstream.on('connection', (ws, request) => {
    auth = request.headers.authorization;
    ws.on('message', (data) => ws.send(data));
  });
  let socket: Socket | undefined;
  let serial = '';
  const launch = vi.fn(async (args: readonly string[]) => {
    if (args[0] === 'tconn' && !args[2]) {
      serial = args[1]!;
      const port = Number(serial.split(':')[1]);
      socket = createConnection(port, '127.0.0.1');
      await once(socket, 'connect');
    }
    return { exitCode: 0, stdout: serial, stderr: '' };
  });
  const terminate = vi.fn(async () => {});
  const startServer = async () => ({ wait: new Promise<void>(() => {}), terminate });
  const close = vi.fn(async () => {});
  const getInteractor = vi.fn<HarmonyProviderBinding['getInteractor']>();
  const loadRuntime = vi.fn<HarmonyProviderBinding['loadRuntime']>();
  let directory = '';
  const registration = await harmonyRegistration({ url, token }, async (_, dir) => {
    directory = dir;
    return { launch, startServer, getInteractor, loadRuntime, close };
  });
  const { runtime, platformModule } = registration;
  const job = { ...lease, backend: 'harmonyos-instance' as const };
  const scope = { leaseProvider: 'adc', leaseId: job.leaseId };
  const lifecycle = runtime.leaseLifecycle;
  try {
    const wrongBackend = await lifecycle.allocate!(lease);
    expect(wrongBackend).toBeUndefined();
    const allocated = await lifecycle.allocate!(job);
    const inventory = await runtime.deviceInventoryProvider(scope);
    const device = inventory?.[0];
    if (!device) throw new Error('No leased device');
    expect(device.id).toBe(serial);
    const owned = runtime.ownsDevice(device);
    const foreign = { ...device, id: 'foreign' };
    const otherOwned = runtime.ownsDevice(foreign);
    expect(owned).toBe(true);
    expect(otherOwned).toBe(false);
    const hidden = await runtime.deviceInventoryProvider({ ...scope, leaseId: 'other' });
    const unrelated = await runtime.deviceInventoryProvider({ ...scope, leaseProvider: 'other' });
    const android = await runtime.deviceInventoryProvider({ ...scope, platform: 'android' });
    expect(allocated?.device).toEqual(device);
    expect(hidden).toEqual([]);
    expect(unrelated).toBeNull();
    expect(android).toEqual([]);
    runtime.getInteractor(foreign);
    runtime.getInteractor(device);
    expect(getInteractor).toHaveBeenCalledExactlyOnceWith(device, undefined);
    await platformModule.loadRuntime({} as PlatformRuntimeHost);
    expect(loadRuntime).toHaveBeenCalledWith(
      expect.anything(),
      platformModule.owner,
      runtime.ownsDevice,
    );
    await lifecycle.heartbeat!(job);
    expect(auth).toBe('Bearer ' + token);
    if (!socket) throw new Error('HDC never attached');
    const data = once(socket, 'data');
    const frame = Buffer.from([0, 0xff, 0x7f, 0x01]);
    socket.write(frame);
    const [result] = await data;
    expect(result).toEqual(frame);
    const dropped = once(socket, 'close');
    for (const ws of upstream.clients) ws.terminate();
    await dropped;
    // The local peer can see EOF before the relay's close callback runs.
    await vi.waitFor(async () => {
      const afterDrop = await runtime.deviceInventoryProvider(scope);
      expect(afterDrop).toEqual([]);
    });
    const heartbeat = await lifecycle.heartbeat!(job).catch((error: unknown) => error);
    const ended = isProviderInstanceEndedError(heartbeat);
    expect(ended).toBe(true);
    const release = await lifecycle.release!(job);
    expect(release).toEqual({ release: 'confirmed' });
    const afterRelease = runtime.ownsDevice(device);
    expect(afterRelease).toBe(false);
  } finally {
    await runtime.shutdown();
    await registration.dispose();
    upstream.close();
  }
  expect(terminate).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  const remains = existsSync(directory);
  expect(remains).toBe(false);
});

it('removes the private HDC directory if the managed platform cannot bind', async () => {
  const url = new URL(data.hdcWebSocketUrl);
  let directory = '';
  const pending = harmonyRegistration({ url, token }, async (_, dir) => {
    directory = dir;
    throw new Error('binding failed');
  });
  await expect(pending).rejects.toThrow('binding failed');
  expect(directory).not.toBe('');
  const remains = existsSync(directory);
  expect(remains).toBe(false);
});
