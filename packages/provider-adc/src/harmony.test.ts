import { once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { hostedAttachment } from './client.ts';
import { isProviderInstanceEndedError } from '@agent-device/contracts/lease-scope';
import { hdcTunnel } from './harmony.ts';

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
  const tunnel = hdcTunnel({ url, token }, { launch, startServer });
  try {
    const controller = new AbortController();
    const id = await tunnel.connect(controller.signal);
    expect(id).toBe(serial);
    expect(auth).toBe('Bearer ' + token);
    if (!socket) throw new Error('HDC never attached');
    const data = once(socket, 'data');
    const frame = Buffer.from([0, 0xff, 0x7f, 0x01]);
    socket.write(frame);
    const [result] = await data;
    expect(result).toEqual(frame);
    const dropped = once(tunnel.closed, 'abort');
    for (const ws of upstream.clients) ws.terminate();
    await dropped;
    const ended = isProviderInstanceEndedError(tunnel.closed.reason);
    expect(ended).toBe(true);
  } finally {
    await tunnel.close();
    upstream.close();
  }
  expect(terminate).toHaveBeenCalledOnce();
});
