import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import type { DeviceLease } from '@agent-device/contracts/device';
import { AppError } from '@agent-device/kernel/errors';

import { NAVIGATION_KEYS } from './keys.ts';
import { createTvRuntime } from './runtime.ts';
import type { SnapshotCapture } from './snapshot.ts';
import type { TvConnection } from './tv.ts';

export const APP_ID = 'com.example.app';
export const VIEWPORT = { width: 1920, height: 1080 };
export const FRAME = Buffer.from('png frame');

export const SIGN_IN_RECT = { x: 0, y: 0, width: 1920, height: 1080 };
export const CAPTURE: SnapshotCapture = {
  title: 'Example',
  truncated: false,
  viewport: VIEWPORT,
  pageScale: 1,
  // The DOM walk gives every node it keeps a rect.
  nodes: [
    { index: 0, depth: 0, type: 'main', label: 'Home' },
    { index: 1, depth: 1, parentIndex: 0, type: 'section', label: 'Settings' },
    { index: 2, depth: 2, parentIndex: 1, type: 'button', label: 'Sound', hittable: true },
    { index: 3, depth: 1, parentIndex: 0, type: 'section', label: 'Library' },
    { index: 4, depth: 2, parentIndex: 3, type: 'button', label: 'Movies', hittable: true },
    { index: 5, depth: 2, parentIndex: 3, type: 'p', label: 'New this week' },
  ].map((node) => ({ ...node, rect: { x: 0, y: 0, width: 200, height: 40 } })),
  covers: {
    4: { type: 'dialog', label: 'Sign in', rect: SIGN_IN_RECT },
  },
};

export const cleanups: (() => Promise<void> | void)[] = [];

export function lease(leaseId: string): DeviceLease {
  return {
    leaseId,
    tenantId: 'tenant',
    runId: 'run',
    backend: 'android-instance',
    leaseProvider: 'webos',
    createdAt: 0,
    heartbeatAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
}

function frame(text: string): Buffer {
  const payload = Buffer.from(text);
  const length =
    payload.length < 126
      ? Buffer.from([payload.length])
      : payload.length < 65_536
        ? Buffer.from([126, payload.length >> 8, payload.length & 0xff])
        : Buffer.concat([Buffer.from([127]), bigEndian64(payload.length)]);
  return Buffer.concat([Buffer.from([0x81]), length, payload]);
}

function bigEndian64(value: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(value));
  return buffer;
}

function readMaskedFrame(buffer: Buffer): { text: string; opcode: number; rest: Buffer } | null {
  if (buffer.length < 2) return null;
  let length = buffer[1]! & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  }
  if (buffer.length < offset + 4 + length) return null;
  const mask = buffer.subarray(offset, offset + 4);
  const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
  for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ mask[i % 4]!;
  return {
    text: payload.toString('utf8'),
    opcode: buffer[0]! & 0x0f,
    rest: buffer.subarray(offset + 4 + length),
  };
}

// Lists the app page while it runs, records every CDP call, and answers each with an empty
// result, except the readiness, viewport, visibility and snapshot reads and the screenshot.
export async function fakePage() {
  const sockets = new Set<Duplex>();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let running = true;
  let loaded = true;
  let visibility = 'visible';
  let pageScale: number | null = 1;
  let snapshot = CAPTURE;
  let readinessChecks = 0;
  let onCall:
    | ((
        method: string,
        params: Record<string, unknown>,
      ) => { error: { code: number; message: string } } | void)
    | undefined;
  const evaluated = (expression: string) => {
    if (expression.includes('readyState')) {
      readinessChecks += 1;
      return loaded;
    }
    if (expression === '({ width: innerWidth, height: innerHeight })') return VIEWPORT;
    if (expression === 'document.visibilityState') return visibility;
    return { ...snapshot, pageScale };
  };
  const answer = (method: string, params: Record<string, unknown>) => {
    if (method === 'Page.captureScreenshot') return { data: FRAME.toString('base64') };
    if (method !== 'Runtime.evaluate') return {};
    return { result: { value: evaluated(String(params.expression ?? '')) } };
  };
  const server = createServer((_request, response) => {
    const target = { title: APP_ID, url: `http://tv/${APP_ID}/`, webSocketDebuggerUrl: page.url };
    response.end(JSON.stringify(running ? [target] : []));
  });
  server.on('upgrade', (request: IncomingMessage, socket: Duplex) => {
    sockets.add(socket);
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (let read = readMaskedFrame(pending); read; read = readMaskedFrame(pending)) {
        pending = read.rest;
        if (read.opcode === 0x8) return void socket.end();
        const { id, method, params = {} } = JSON.parse(read.text);
        calls.push({ method, params });
        const custom = onCall?.(method, params);
        const reply = custom ? { id, ...custom } : { id, result: answer(method, params) };
        socket.write(frame(JSON.stringify(reply)));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const page = {
    url: `ws://127.0.0.1:${address.port}/devtools/page/1`,
    calls,
    drop: () => {
      for (const socket of sockets) socket.destroy();
    },
    exitApp: () => {
      running = false;
    },
    keepLoading: () => {
      loaded = false;
    },
    hide: () => {
      visibility = 'hidden';
    },
    show: (capture: SnapshotCapture) => {
      snapshot = capture;
    },
    zoom: (scale: number | null) => {
      pageScale = scale;
    },
    readinessChecks: () => readinessChecks,
    onCall: (handler: typeof onCall) => {
      onCall = handler;
    },
    close: async () => {
      page.drop();
      server.close();
      await once(server, 'close');
    },
  };
  cleanups.push(page.close);
  return page;
}

export type FakeTvOptions = Readonly<{
  onConnect?: () => Promise<unknown>;
  onLaunch?: () => Promise<unknown>;
  removal?: () => Promise<void>;
  appClose?: () => Promise<void>;
  appList?: () => Promise<void>;
}>;

// One physical TV that answers to any requested name, as an IP and IP:port reach the same Tizen TV.
export async function tvRuntime(options: FakeTvOptions = {}) {
  const {
    onConnect = async () => undefined,
    onLaunch = async () => undefined,
    removal = async () => undefined,
    appClose = async () => undefined,
    appList = async () => undefined,
  } = options;
  const page = await fakePage();
  const tunnel = { closed: 0, onClose: [] as (() => void)[] };
  const signals = {
    close: [] as (AbortSignal | undefined)[],
    listApps: [] as (AbortSignal | undefined)[],
  };
  const tv = (requested: string | undefined): TvConnection => ({
    id: 'tv-1',
    name: requested ?? 'living-room',
    launch: async (appId) => {
      await onLaunch();
      return {
        target: { title: appId, url: `http://tv/${appId}/`, webSocketDebuggerUrl: page.url },
        onClose: (listener) => tunnel.onClose.push(listener),
        close: async () => {
          tunnel.closed++;
          await removal();
        },
      };
    },
    close: async (_appId, closeOptions) => {
      signals.close.push(closeOptions?.signal);
      await appClose();
    },
    listApps: async (listOptions) => {
      signals.listApps.push(listOptions?.signal);
      await appList();
      return [{ id: APP_ID, name: 'Example' }];
    },
  });
  const { runtime, platformModule } = createTvRuntime(
    {
      provider: 'webos',
      label: 'webOS',
      remoteKeys: NAVIGATION_KEYS,
      connectTv: async (requested) => {
        await onConnect();
        return tv(requested);
      },
    },
    { createError: (code, message, details) => new AppError(code, message, details) },
  );
  cleanups.push(runtime.shutdown);
  const allocated = await runtime.leaseLifecycle.allocate(lease('lease-a'));
  assert.ok(allocated);
  return { runtime, platformModule, device: allocated.device, page, tunnel, signals };
}

export async function openedTv(options?: FakeTvOptions) {
  const opened = await tvRuntime(options);
  await opened.runtime.getInteractor(opened.device)!.open(APP_ID);
  return opened;
}
