import { createServer } from 'node:https';
import { ChildProcess, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { createConnection, createServer as createSocketServer } from 'node:net';
import { mkdtempForTest } from '@agent-device/test-kit';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { WebSocketServer, type ClientOptions } from 'ws';
import { prepareAdb } from './tunnel.ts';

function tlsFixture(name: string) {
  return new URL(`../../../test/integration/provider-scenarios/fixtures/${name}`, import.meta.url);
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

vi.mock('ws', async (importOriginal) => {
  const ws = await importOriginal<typeof import('ws')>();
  const ca = await readFile(tlsFixture('localhost-cert.pem'));
  return {
    ...ws,
    default: class extends ws.WebSocket {
      constructor(url: URL, options: ClientOptions) {
        super(url, { ...options, ca });
      }
    },
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const child = await importOriginal<typeof import('node:child_process')>();
  return { ...child, fork: vi.fn(child.fork) };
});

vi.mock('node:net', async (importOriginal) => {
  const net = await importOriginal<typeof import('node:net')>();
  return { ...net, createServer: vi.fn(net.createServer) };
});

it.skipIf(process.platform === 'win32').each([
  [0, 'abort'],
  [1, 'abort'],
  [0, 'close'],
  [1, 'close'],
] as const)('stops startup at socket %i on %s', async (index, action) => {
  const caller = new AbortController();
  const reason = new Error('cancel during startup');
  vi.mocked(createSocketServer).mockClear();
  const tunnel = prepareAdb({ url: new URL('wss://adc.test'), token: 'lease' }, {}, caller.signal);
  const servers = vi.mocked(createSocketServer).mock.results;
  const listener = servers[index]!;
  if (listener.type !== 'return') throw new Error('Expected a socket listener');
  listener.value.once('listening', () => {
    if (action === 'abort') caller.abort(reason);
    void tunnel.close();
  });
  vi.mocked(fork)
    .mockClear()
    .mockImplementationOnce(() => {
      throw new Error('late supervisor');
    });
  try {
    const opening = tunnel.connect();
    if (action === 'abort') await expect(opening).rejects.toBe(reason);
    else {
      await expect(opening).rejects.toMatchObject({ code: 'DEVICE_NOT_FOUND' });
      expect(caller.signal.aborted).toBe(false);
    }
    expect(fork).not.toHaveBeenCalled();
  } finally {
    vi.mocked(fork).mockReset();
    await tunnel.close();
  }
});

it.skipIf(process.platform === 'win32')(
  'settles an open closed before the listening event',
  async () => {
    const tunnel = prepareAdb(
      { url: new URL('wss://adc.test'), token: 'lease' },
      {},
      new AbortController().signal,
    );
    const opening = tunnel.connect();
    const closing = tunnel.close();
    await expect(opening).rejects.toMatchObject({ code: 'DEVICE_NOT_FOUND' });
    await closing;
  },
);

it.skipIf(process.platform === 'win32')(
  'consumes a failed bind even when the caller immediately cancels',
  async () => {
    const caller = new AbortController();
    const tunnel = prepareAdb(
      { url: new URL('wss://adc.test'), token: 'lease' },
      {},
      caller.signal,
    );
    // A missing parent makes the real socket bind emit an error on the next tick.
    await rmdir(path.dirname(tunnel.serial.slice('localfilesystem:'.length)));
    try {
      const opening = tunnel.connect();
      caller.abort();
      await expect(opening).rejects.toMatchObject({ syscall: 'listen' });
    } finally {
      await tunnel.close();
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'ends readiness but reports a failed process group cleanup on close',
  async () => {
    const tunnel = prepareAdb(
      { url: new URL('wss://adc.test'), token: 'lease' },
      {},
      new AbortController().signal,
    );
    const failure = new Error('group cleanup failed');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw failure;
    });
    vi.mocked(fork).mockImplementationOnce(() => {
      const child = new ChildProcess();
      Object.defineProperty(child, 'pid', { value: 12345 });
      queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
      return child;
    });
    try {
      await expect(tunnel.connect()).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
      expect(tunnel.closed.aborted).toBe(true);
      expect(kill).toHaveBeenCalledWith(-12345, 'SIGKILL');
    } finally {
      kill.mockRestore();
      await expect(tunnel.close()).rejects.toBe(failure);
    }
  },
);

it.skipIf(process.platform === 'win32')('cleans up when the supervisor cannot spawn', async () => {
  const child = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const tunnel = prepareAdb(
    { url: new URL('wss://adc.test'), token: 'lease' },
    {},
    AbortSignal.timeout(5000),
  );
  const directory = path.dirname(tunnel.serial.slice('localfilesystem:'.length));
  vi.mocked(fork).mockImplementationOnce(() =>
    child.fork('unused', [], { execPath: path.join(directory, 'missing-node') }),
  );
  try {
    await expect(tunnel.connect()).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      cause: { code: 'ENOENT' },
    });
    expect(tunnel.closed.aborted).toBe(true);
  } finally {
    await tunnel.close();
  }
  await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(directory + '-closed')).rejects.toMatchObject({ code: 'ENOENT' });
});

it.skipIf(process.platform === 'win32')(
  'retries removal of the retired directory without touching a reused socket path',
  async () => {
    const tunnel = prepareAdb(
      { url: new URL('wss://adc.test'), token: 'lease' },
      {},
      new AbortController().signal,
    );
    const directory = path.dirname(tunnel.serial.slice('localfilesystem:'.length));
    vi.mocked(rm).mockRejectedValueOnce(new Error('temporary cleanup failure'));
    await expect(tunnel.close()).rejects.toThrow('temporary cleanup failure');
    await writeFile(directory, 'unrelated', { flag: 'wx' });
    try {
      await tunnel.close();
      await expect(readFile(directory, 'utf8')).resolves.toBe('unrelated');
      await expect(stat(directory + '-closed')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(directory, { force: true });
      await tunnel.close();
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'enables burst mode only on the private ADB server, relays bytes and reaps it on disconnect',
  async () => {
    const sdk = await mkdtempForTest('adc-sdk-');
    const platformTools = path.join(sdk, 'platform-tools');
    await mkdir(platformTools);
    const adb = path.join(platformTools, 'adb');
    // Exercise the real child lifecycle with the two adb responses needed for readiness.
    const executable = [
      '#!/usr/bin/env node',
      "const net = require('node:net');",
      'const args = process.argv.slice(2);',
      "const role = args.includes('nodaemon') ? 'server' : 'client';",
      "require('node:fs').writeFileSync(__dirname + '/' + role, process.env.ADB_BURST_MODE ?? 'unset');",
      "if (args.includes('nodaemon')) net.createServer().listen(args[1].slice('localfilesystem:'.length));",
      "if (args.includes('get-state')) process.stdout.write('device');",
    ].join('\n');
    await writeFile(adb, executable, { mode: 0o700 });

    const cert = await readFile(tlsFixture('localhost-cert.pem'));
    const key = await readFile(tlsFixture('localhost-key.pem'));
    const tls = createServer({ cert, key });
    const vendor = new WebSocketServer({ server: tls });
    tls.listen(0, '127.0.0.1');
    let tunnel: ReturnType<typeof prepareAdb> | undefined;
    try {
      await once(vendor, 'listening');
      const address = vendor.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
      const url = new URL(`wss://127.0.0.1:${address.port}/v2/leases/one/adb`);
      const handshake = once(vendor, 'connection');
      vendor.on('connection', (ws) => ws.on('message', (message) => ws.send(message)));
      const signal = AbortSignal.timeout(10_000);
      tunnel = prepareAdb(
        { url, token: 'lease-token' },
        { ...process.env, ANDROID_HOME: sdk, ADB_BURST_MODE: '0' },
        signal,
      );
      await tunnel.connect();
      expect(await readFile(path.join(platformTools, 'server'), 'utf8')).toBe('1');
      expect(await readFile(path.join(platformTools, 'client'), 'utf8')).toBe('unset');
      const socketPath = tunnel.serial.slice('localfilesystem:'.length);
      const directory = path.dirname(socketPath);
      const metadata = await stat(directory);
      expect(metadata.mode & 0o777).toBe(0o700);
      const local = createConnection(socketPath);
      try {
        const [, request] = await handshake;
        expect(request.headers.authorization).toBe('Bearer lease-token');
        const echoed = once(local, 'data');
        local.write('ADB bytes');
        const [bytes] = await echoed;
        expect(bytes.toString()).toBe('ADB bytes');
      } finally {
        local.destroy();
      }
      vi.mocked(rm).mockRejectedValueOnce(new Error('temporary cleanup failure'));
      const first = tunnel.close();
      expect(tunnel.close()).toBe(first);
      await expect(first).rejects.toThrow('temporary cleanup failure');
      expect(tunnel.closed.aborted).toBe(true);
      await tunnel.close();
      tunnel = undefined;
      await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(directory + '-closed')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await tunnel?.close();
      for (const ws of vendor.clients) ws.terminate();
      await new Promise<void>((resolve) => vendor.close(() => resolve()));
      await new Promise<void>((resolve) => tls.close(() => resolve()));
      await rm(sdk, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'removes the socket directory when adb exits on its own',
  async () => {
    const root = await mkdtempForTest('adc-supervisor-');
    const directory = path.join(root, 'sockets');
    await mkdir(directory);
    const helper = new URL('./device-server.mjs', import.meta.url);
    const supervisor = fork(helper, ['/usr/bin/true', directory], { execArgv: [] });
    const [code] = await once(supervisor, 'exit');
    expect(code).toBe(0);
    await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(directory + '-closed')).rejects.toMatchObject({ code: 'ENOENT' });
  },
);
