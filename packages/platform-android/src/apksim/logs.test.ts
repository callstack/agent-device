import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { AppLogLiveHandle, AppLogRuntimeHost } from '@agent-device/contracts/app-log-runtime';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { createAndroidAppLogRuntime } from '../logs/runtime.ts';
import type { AppCrash } from './lifecycle.ts';
import { registerApksimOwner } from './owner.ts';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock(import('./control.ts'), async (original) => ({
  ...(await original()),
  instanceRoot: () => state.root,
}));

const device = { platform: 'android', kind: 'simulator', id: 'apksim:d', name: 'd' } as const;
const paths = { outputPath: '/tmp/app.log', pidPath: '/tmp/app-log.pid' };
const input = {
  sessionId: 's',
  lifetimeId: 'l',
  appBundleId: 'dev.example',
  ...paths,
  fence: { token: 'f', generation: 1 },
};
const line = (tag: string, text: string) => `12-16 10:45:27.459  6694 10730750 I ${tag}: ${text}\n`;

let base: string;
let crash: AppCrash | undefined;
let runningPackage = input.appBundleId;
const apps: Array<{ quit(): Promise<void> }> = [];
const handles: AppLogLiveHandle[] = [];

beforeEach(async () => {
  crash = undefined;
  runningPackage = input.appBundleId;
  base = await fs.realpath(await mkdtempForTest('a'));
  state.root = path.join(base, 'run', 'd');
  await fs.mkdir(state.root, { recursive: true });
});
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.finish();
  for (const app of apps.splice(0)) await app.quit();
  await fs.rm(base, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('apksim app logs', () => {
  test('follows the control socket without the tags that repeat typed text', async () => {
    const app = await runApp({
      buffer: [line('droidsim-ctl', 'input marker'), line('droidsim-ime', 'commit marker')],
    });
    const host = hostFixture();
    const { handle, envelope } = await start(host);
    app.log(line('App', 'ready'));
    await vi.waitFor(() => expect(host.text()).toBe(line('App', 'ready')));
    expect(handle.inspect()).toMatchObject({ backend: 'android', state: 'active' });
    expect(envelope.descriptor.body).toMatchObject({ transport: 'android-apksim-control' });

    expect(await handle.finish()).toMatchObject({ status: 'completed' });
    await vi.waitFor(() => expect(app.streams()).toBe(0));
    expect(host.disposed()).toBe(true);
  });

  test('outlives its request and keeps split characters whole', async () => {
    const app = await runApp();
    const host = hostFixture();
    const request = new AbortController();
    const { handle } = await start(host, request.signal);
    request.abort(new Error('request ended'));
    const bytes = Buffer.from(line('App', '雪'));
    const split = bytes.indexOf(0xe9) + 1;
    app.log(bytes.subarray(0, split));
    await vi.waitFor(() => expect(host.text()).toContain('App'));
    app.log(bytes.subarray(split));
    await vi.waitFor(() => expect(host.text()).toBe(line('App', '雪')));
    await handle.finish();
  });

  test('reattaches to the relaunched app and ends a cut line', async () => {
    const host = hostFixture();
    const first = await runApp({ buffer: [line('App', 'one'), 'cut'] });
    const { handle } = await start(host);
    await vi.waitFor(() => expect(host.text()).toContain('cut'));
    await first.quit();
    await vi.waitFor(() => expect(handle.inspect().state).toBe('recovering'));

    const second = await runApp({ buffer: [line('App', 'two')] });
    await vi.waitFor(() =>
      expect(host.text()).toBe(`${line('App', 'one')}cut\n${line('App', 'two')}`),
    );
    expect(handle.inspect().state).toBe('active');
    await handle.finish();
    await vi.waitFor(() => expect(second.streams()).toBe(0));
  });

  test('waits for an app that is not running yet', async () => {
    const host = hostFixture();
    const { handle } = await start(host);
    expect(handle.inspect().state).toBe('recovering');
    await runApp({ buffer: [line('App', 'late')] });
    await vi.waitFor(() => expect(host.text()).toBe(line('App', 'late')));
    await handle.finish();
  });

  test('ignores another package that runs on the instance', async () => {
    runningPackage = 'dev.other';
    const app = await runApp({ buffer: [line('App', 'other')] });
    const host = hostFixture();
    const { handle } = await start(host);
    expect(handle.inspect().state).toBe('recovering');
    expect(app.streams()).toBe(0);
    await handle.finish();
  });

  test('keeps reading while the sink is slow, then stops at the pending limit', async () => {
    const app = await runApp();
    const release = Promise.withResolvers<void>();
    const host = hostFixture(async () => await release.promise);
    const { handle } = await start(host);
    await app.log(Buffer.alloc(8 * 1024 * 1024, 'x'));
    expect(handle.inspect().state).toBe('active');
    void app.log(Buffer.alloc(9 * 1024 * 1024, 'x'));
    await vi.waitFor(() => expect(app.streams()).toBe(0));
    await vi.waitFor(() => expect(handle.inspect().state).toBe('failed'));
    release.resolve();
    expect(await handle.finish()).toMatchObject({ status: 'completed' });
  });

  test('a failed write ends the stream', async () => {
    const app = await runApp({ buffer: [line('App', 'one')] });
    const host = hostFixture(async () => await Promise.reject(new Error('disk full')));
    const { handle } = await start(host);
    await vi.waitFor(() => expect(handle.inspect().state).toBe('failed'));
    await vi.waitFor(() => expect(app.streams()).toBe(0));
    await handle.finish();
  });

  test('refuses an instance another process owns', async () => {
    await runApp({ owned: false });
    const host = hostFixture();
    await expect(start(host)).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    expect(host.opened()).toBe(0);
  });

  test('waits when a stopped app left its socket file behind', async () => {
    const socketPath = path.join(state.root, 'control.sock');
    const server = net.createServer().listen(socketPath);
    await once(server, 'listening');
    await fs.link(socketPath, `${socketPath}.kept`);
    server.close();
    await once(server, 'close');
    await fs.rename(`${socketPath}.kept`, socketPath);
    const { handle } = await start(hostFixture());
    expect(handle.inspect().state).toBe('recovering');
    await handle.finish();
  });

  test('cancellation before the header closes the socket and the output', async () => {
    const app = await runApp({ header: '' });
    const host = hostFixture();
    const request = new AbortController();
    const reason = new Error('cancelled');
    const starting = start(host, request.signal);
    await vi.waitFor(() => expect(app.streams()).toBe(1));
    request.abort(reason);
    await expect(starting).rejects.toBe(reason);
    await vi.waitFor(() => expect(app.streams()).toBe(0));
    expect(host.disposed()).toBe(true);
  });

  test.each([
    { header: 'ERR logcat: private text\n', message: 'apksim rejected the command.' },
    { header: 'OK 0\n', message: 'Invalid or incomplete apksim control response.' },
    { header: 'STREAM', end: true, message: 'Invalid or incomplete apksim control response.' },
  ])('rejects the reply $header', async ({ header, end, message }) => {
    await runApp({ header, end });
    await expect(start(hostFixture())).rejects.toMatchObject({ code: 'COMMAND_FAILED', message });
  });

  test('leaves nothing to recover after the daemon exits', async () => {
    const host = hostFixture();
    const { handle, envelope, operations } = await start(host);
    await handle.finish();
    expect(await operations.appLogReattach?.({ envelope })).toEqual({ status: 'missing' });
    expect(await operations.appLogCleanup?.({ envelope })).toEqual({ status: 'already-missing' });
  });

  test('doctor reports whether the app runs, and the crash that ended it', async () => {
    const { operations } = await bind(hostFixture());
    expect(await operations.appLogDoctor?.({})).toMatchObject({
      checks: { apksimControlAvailable: false },
      notes: [],
    });
    crash = { path: '/run/d/last_crash.txt', packageName: 'dev.example' };
    expect((await operations.appLogDoctor?.({ appBundleId: 'dev.example' }))?.notes).toEqual([
      'The app crashed on apksim.',
      'Read the crash report at /run/d/last_crash.txt. Then run open dev.example to start the app again.',
    ]);
    expect(await operations.appLogDoctor?.({ appBundleId: 'dev.other' })).toMatchObject({
      notes: [],
    });
    await runApp();
    expect(await operations.appLogDoctor?.({})).toMatchObject({
      checks: { apksimControlAvailable: true },
      notes: [],
    });
  });
});

async function bind(host: ReturnType<typeof hostFixture>, signal = new AbortController().signal) {
  return await createAndroidAppLogRuntime(host.host, {
    attachment: () => undefined,
    crashReport: async (_instance, name) =>
      name === undefined || name === crash?.packageName ? crash : undefined,
    owns: (_instance, name) => name === runningPackage,
  }).bind({
    device,
    intent: { kind: 'ordinary' },
    scope: { signal, diagnostics: { emit: () => {} }, progress: { report: () => {} } },
  });
}

async function start(host: ReturnType<typeof hostFixture>, signal?: AbortSignal) {
  const { operations } = await bind(host, signal);
  const { pendingHandle, envelope } = await operations.appLogStart!(input);
  const handle = pendingHandle.transfer();
  handles.push(handle);
  return { handle, envelope, operations };
}

/** An app whose control socket answers `ping`, and `logcat` as apksim does, `TAG:S` filters included. */
async function runApp(
  options: { buffer?: string[]; header?: string; end?: boolean; owned?: boolean } = {},
): Promise<{
  log(text: string | Buffer): Promise<void>;
  streams(): number;
  quit(): Promise<void>;
}> {
  const streams = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', (data) => {
      const [name, ...args] = data.toString().trim().split(' ');
      if (name === 'ping') return void socket.end('OK 5\npong\n');
      streams.add(socket);
      socket.on('close', () => streams.delete(socket));
      socket.write(options.header ?? 'STREAM\n');
      if (options.end) return void socket.end();
      for (const text of options.buffer ?? [])
        if (!args.some((arg) => arg.endsWith(':S') && text.includes(` ${arg.slice(0, -1)} `)))
          socket.write(text);
    });
  });
  const socketPath = path.join(state.root, 'control.sock');
  server.listen(socketPath);
  await once(server, 'listening');
  const registration =
    options.owned === false
      ? undefined
      : registerApksimOwner(state.root, readCurrentOwnerIdentity());
  const app = {
    log: async (text: string | Buffer) => {
      for (const socket of streams)
        await new Promise<void>((resolve) => socket.write(text, () => resolve()));
    },
    streams: () => streams.size,
    quit: async () => {
      if (!server.listening) return;
      for (const socket of streams) socket.end();
      server.close();
      await registration?.release();
    },
  };
  apps.push(app);
  return app;
}

function hostFixture(write: () => Promise<void> = async () => undefined) {
  const written: string[] = [];
  let opened = 0;
  let disposed = false;
  const host = {
    artifacts: { resolveSession: () => paths },
    outputs: {
      openAppend: async () => {
        opened += 1;
        return {
          write: async (chunk: string) => {
            written.push(chunk);
            await write();
          },
          [Symbol.asyncDispose]: async () => {
            disposed = true;
          },
        };
      },
    },
    processes: { readMarker: async () => ({ status: 'missing' }) },
    // The plan streams through the control socket, never through the host process transport.
    processTransports: {
      resolve: async () => ({
        mode: 'local',
        start: async () => await Promise.reject(new Error('host transport used')),
      }),
    },
    clock: {
      now: () => 100,
      sleep: async (_ms: number, signal?: AbortSignal) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        signal?.throwIfAborted();
      },
    },
  } as unknown as AppLogRuntimeHost;
  return { host, text: () => written.join(''), opened: () => opened, disposed: () => disposed };
}
