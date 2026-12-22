import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { withCommandHost } from '@agent-device/host-kit/command';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { androidRuntimeHost } from '../runtime.fixtures.ts';
import { createAndroidPlatformRuntime } from '../runtime.ts';
import * as androidCli from './android-cli.ts';
import { cleanupApksimForOwner, registerApksimOwner } from './owner.ts';

const state = vi.hoisted(() => ({ root: '', keepsAttachedLinks: false }));
vi.mock(import('@agent-device/host-kit/host-file'), async (original) => {
  const files = await original();
  return {
    ...files,
    unlinkHostFile: async (file) => {
      if (state.keepsAttachedLinks && file.includes('/.at-')) throw new Error('EACCES');
      await files.unlinkHostFile(file);
    },
  };
});
vi.mock(import('./control.ts'), async (original) => ({
  ...(await original()),
  instanceRoot: () => state.root,
}));

const device = { platform: 'android', kind: 'simulator', id: 'apksim:d', name: 'd' } as const;
const name = 'dev.example';
const url = 'example://item';
/** The app has no activity for this link. */
const unhandled = 'example://unhandled';
/** The app never answers this link. */
const silent = 'example://silent';
const input = {
  target: name,
  positionals: [name],
  appBundleId: name,
  surface: 'app',
  hasExistingSession: false,
  relaunch: false,
  prewarmRunnerBeforeOpen: false,
  enableTestIme: false,
  stateDir: '/state',
  execution: {},
} as const;
const close = { positionals: [], appBundleId: name, surface: 'app', execution: {} } as const;
const finalize = {
  appBundleId: name,
  surface: 'app',
  retainRunner: false,
  stateDir: '/state',
  shutdownTarget: false,
} as const;
const tap = {
  point: { x: 1, y: 1 },
  options: {
    button: 'primary',
    count: 1,
    intervalMs: 0,
    holdMs: 0,
    jitterPx: 0,
    doubleTap: false,
  },
} as const;

const stale = {
  code: 'DEVICE_IN_USE',
  details: { reason: 'android_apksim_attachment_stale', dispatched: 'no' },
};

let home: string;
let runtime: ReturnType<typeof createAndroidPlatformRuntime>;
const owners: Array<{ stop(): Promise<void> }> = [];

beforeEach(async () => {
  state.keepsAttachedLinks = false;
  home = await fs.realpath(await mkdtempForTest('a'));
  state.root = path.join(home, '.apksim', 'run', 'd');
  await fs.mkdir(state.root, { recursive: true });
  runtime = createAndroidPlatformRuntime(androidRuntimeHost());
  vi.spyOn(androidCli, 'resolveAndroidCli').mockResolvedValue('/cli/android');
});
afterEach(async () => {
  state.keepsAttachedLinks = false;
  await runtime.shutdown();
  for (const owner of owners.splice(0)) await owner.stop();
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

/** The control socket of an app that a process outside this daemon launched. */
async function startForeignApp(packageName = name) {
  const commands: string[] = [];
  let onCommand = (_command: string) => {};
  const activity = `${packageName}/.Main`;
  const replies: Record<string, string> = {
    ping: 'pong',
    windows: JSON.stringify({ windows: [{ activity: null }, { activity }] }),
    am: `Status: ok\nActivity: ${activity}\n`,
  };
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      const command = data.toString().trim();
      commands.push(command);
      onCommand(command);
      if (command.includes(silent)) return;
      const known = command.includes(unhandled) ? 'Status: ok\n' : replies[command.split(' ')[0]!];
      const reply = known ?? 'ok';
      socket.end(`OK ${reply.length}\n${reply}`);
    });
  });
  server.listen(path.join(state.root, 'control.sock'));
  await once(server, 'listening');
  const app = {
    onCommand: (listener: typeof onCommand) => {
      onCommand = listener;
    },
    /** Commands that change the app or end it. */
    changes: () => commands.filter((command) => !['ping', 'windows'].includes(command)),
    stop: async () => {
      if (!server.listening) return;
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
  owners.push(app);
  return app;
}

const held = async () =>
  (await fs.readdir(path.join(home, '.apksim'))).filter((entry) => entry !== 'run');

const run = async <T>(work: () => Promise<T>) =>
  await withCommandHost({ host: createTestHostEnvironment(), requestEnv: undefined }, work);

async function bound(signal = new AbortController().signal) {
  const { operations } = await runtime.bind({
    device,
    intent: { kind: 'ordinary' },
    scope: { signal, diagnostics: { emit: () => {} }, progress: { report: () => {} } },
  });
  return {
    open: async (request: Parameters<NonNullable<typeof operations.openApplication>>[0]) =>
      await run(async () => await operations.openApplication!(request)),
    tap: async () => await operations.tapPoint!(tap),
    close: async (request: Parameters<NonNullable<typeof operations.closeApplication>>[0]) =>
      await run(async () => await operations.closeApplication!(request)),
    finalize: async () => await operations.finalizeApplicationClose!(finalize),
  };
}

describe.skipIf(process.platform === 'win32')('an app that another process launched', () => {
  test('a plain open attaches, and close leaves the app running', async () => {
    const app = await startForeignApp();
    const session = await bound();
    await expect(session.tap()).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    expect(app.changes()).toEqual([]);

    // `alreadyForeground` advises a relaunch, which this app refuses.
    for (let attempt = 0; attempt < 2; attempt += 1)
      expect(await session.open(input)).toEqual({ appBundleId: name, timing: {} });
    await session.tap();
    await session.open({ ...input, target: url, positionals: [url] });
    expect(app.changes()).toEqual(['input tap 1 1', expect.stringContaining(url)]);

    await expect(session.close({ ...close, positionals: ['dev.other'] })).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
    // A close whose other cleanup failed runs again.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await session.close(close);
      await session.finalize();
      expect(await held()).toEqual([]);
      await expect(session.tap()).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    }
    expect(app.changes()).toHaveLength(2);
  });

  test.each([
    ['a relaunch', { relaunch: true }],
    ['launch arguments', { execution: { launchArgs: ['--window'] } }],
    ['cleared state', { execution: { clearAppState: true } }],
    ['another package', { target: 'dev.other', appBundleId: 'dev.other' }],
  ])('%s is refused before and after attaching', async (_name, change) => {
    const app = await startForeignApp();
    const session = await bound();
    const refused = { code: 'DEVICE_IN_USE' };
    await expect(session.open({ ...input, ...change })).rejects.toMatchObject(refused);
    expect(await held()).toEqual([]);
    await session.open(input);
    await expect(session.open({ ...input, ...change })).rejects.toMatchObject(refused);
    await session.tap();
    expect(app.changes()).toEqual(['input tap 1 1']);
  });

  test('a restarted app gets no command until the next open', async () => {
    const first = await startForeignApp();
    const session = await bound();
    await session.open(input);
    await first.stop();
    await expect(session.tap()).rejects.toMatchObject({
      details: { reason: 'android_apksim_control_unavailable' },
    });
    const second = await startForeignApp();
    await expect(session.tap()).rejects.toMatchObject(stale);
    expect(second.changes()).toEqual([]);
    await session.open(input);
    await session.tap();
    expect(second.changes()).toEqual(['input tap 1 1']);
    expect(first.changes()).toEqual([]);
  });

  test('a link alone reuses an attachment and does not attach to a restarted app', async () => {
    const first = await startForeignApp();
    const session = await bound();
    const linkOnly = { ...input, target: url, positionals: [url] };
    await expect(session.open(linkOnly)).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    await session.open(input);
    await session.open(linkOnly);
    expect(first.changes()).toEqual([expect.stringContaining(url)]);

    await first.stop();
    const second = await startForeignApp();
    await expect(session.open(linkOnly)).rejects.toMatchObject(stale);
    await expect(session.tap()).rejects.toMatchObject(stale);
    expect(second.changes()).toEqual([]);
    await session.open({ ...input, positionals: [name, url] });
    expect(second.changes()).toEqual([expect.stringContaining(url)]);
  });

  test.each([
    ['fails', unhandled, { details: { reason: 'android_apksim_link_not_opened' } }],
    ['is canceled', silent, { message: 'canceled' }],
  ])('a switch to another app whose link %s attaches to nothing', async (_name, link, failure) => {
    const first = await startForeignApp();
    const session = await bound();
    await session.open(input);
    await first.stop();
    const other = await startForeignApp('dev.other');
    const request = new AbortController();
    const switching = await bound(request.signal);
    const opened = switching.open({
      ...input,
      target: 'dev.other',
      appBundleId: 'dev.other',
      positionals: ['dev.other', link],
    });
    const refused = expect(opened).rejects.toMatchObject(failure);
    await vi.waitFor(() => expect(other.changes()).toHaveLength(1));
    if (link === silent) request.abort(new Error('canceled'));
    await refused;

    await expect(session.tap()).rejects.toMatchObject(stale);
    await session.close(close);
    expect(await held()).toEqual([]);
    expect(other.changes()).toEqual([expect.stringContaining(link)]);
  });

  test('a failed link keeps the attachment that carried it', async () => {
    const app = await startForeignApp();
    const session = await bound();
    await session.open(input);
    await expect(
      session.open({ ...input, target: unhandled, positionals: [unhandled] }),
    ).rejects.toMatchObject({ details: { reason: 'android_apksim_link_not_opened' } });
    await session.tap();
    expect(app.changes()).toEqual([expect.stringContaining(unhandled), 'input tap 1 1']);
  });

  test('a link that cannot be removed lets no command through until shutdown removes it', async () => {
    const app = await startForeignApp();
    const session = await bound();
    state.keepsAttachedLinks = true;
    const other = { ...input, target: 'dev.other', appBundleId: 'dev.other' };
    await expect(session.open(other)).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    await expect(session.tap()).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    await session.open(input);
    await session.close(close);
    await expect(session.tap()).rejects.toMatchObject(stale);
    expect(app.changes()).toEqual([]);

    await expect(runtime.shutdown()).rejects.toThrow('EACCES');
    expect(await held()).toHaveLength(1);
    state.keepsAttachedLinks = false;
    await runtime.shutdown();
    expect(await held()).toEqual([]);
  });

  test('a pending attach through another spelling of the name leaves an attachment alone', async ({
    skip,
  }) => {
    const alias = path.join(path.dirname(state.root), 'D');
    const present = await fs.stat(alias).catch(() => undefined);
    skip(!present, 'This volume tells the two spellings apart.');
    const first = await startForeignApp();
    const session = await bound();
    await session.open(input);
    await first.stop();
    const second = await startForeignApp();
    state.root = alias;
    const request = new AbortController();
    const pending = (await bound(request.signal)).open({ ...input, positionals: [name, silent] });
    const canceled = expect(pending).rejects.toThrow('canceled');
    await vi.waitFor(() => expect(second.changes()).toHaveLength(1));

    await expect(session.tap()).rejects.toMatchObject(stale);
    request.abort(new Error('canceled'));
    await canceled;
    expect(second.changes()).toEqual([expect.stringContaining(silent)]);
  });

  test('daemon shutdown and the cleanup of a crashed daemon never quit the app', async () => {
    const app = await startForeignApp();
    const session = await bound();
    await session.open(input);
    // The cleanup of an older CLI quits every app it finds under .ad-.
    expect(await held()).toEqual([expect.not.stringMatching(/^\.ad-/)]);
    await cleanupApksimForOwner({ env: { HOME: home }, cwd: home }, readCurrentOwnerIdentity());
    expect(await held()).toEqual([]);

    await session.finalize();
    await session.open(input);
    expect(await held()).toHaveLength(1);
    await runtime.shutdown();
    expect(await held()).toEqual([]);
    expect(app.changes()).toEqual([]);
  });

  test('cleanup quits a launched app when an attached link cannot be removed', async () => {
    const attached = await startForeignApp();
    await (await bound()).open(input);
    const attachedRoot = state.root;
    state.root = path.join(path.dirname(attachedRoot), 'launched');
    await fs.mkdir(state.root);
    const launched = await startForeignApp('dev.launched');
    registerApksimOwner(state.root, readCurrentOwnerIdentity());
    state.root = attachedRoot;

    state.keepsAttachedLinks = true;
    await expect(
      cleanupApksimForOwner({ env: { HOME: home }, cwd: home }, readCurrentOwnerIdentity()),
    ).rejects.toThrow('EACCES');
    expect(launched.changes()).toEqual(['quit']);
    expect(attached.changes()).toEqual([]);
  });

  test('an app that a daemon launched during the attach is refused', async () => {
    const app = await startForeignApp();
    app.onCommand((command) => {
      if (command === 'windows')
        registerApksimOwner(state.root, { pid: 42, startTime: 'launching' });
    });
    const session = await bound();
    await expect(session.open(input)).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    await expect(session.tap()).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    expect(await held()).toEqual([expect.stringMatching(/^\.ad-/)]);
    expect(app.changes()).toEqual([]);
  });

  test('an app that another daemon launched stays with that daemon', async () => {
    const app = await startForeignApp();
    registerApksimOwner(state.root, { pid: 42, startTime: 'crashed' });
    const links = await held();
    const session = await bound();
    await expect(session.open(input)).rejects.toMatchObject({ code: 'DEVICE_IN_USE' });
    expect(await held()).toEqual(links);
    expect(app.changes()).toEqual([]);
  });
});
