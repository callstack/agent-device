import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { type ExecBackgroundResult, withCommandHost } from '@agent-device/host-kit/command';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { buildStoredZipArchive } from '../manifest.fixtures.ts';
import { androidRuntimeHost } from '../runtime.fixtures.ts';
import { createAndroidPlatformRuntime } from '../runtime.ts';
import * as androidCli from './android-cli.ts';
import { ApksimProcesses } from './lifecycle.ts';
import {
  cleanupApksimForOwner,
  ownedEndpointFits,
  registerApksimOwner,
  reserveApksim,
} from './owner.ts';
import * as packages from './packages.ts';

const state = vi.hoisted(() => ({ root: '', releaseFails: false }));
const launched = vi.hoisted(() => vi.fn<() => ExecBackgroundResult>());
vi.mock(import('@agent-device/host-kit/command'), async (original) => ({
  ...(await original()),
  runCmdBackground: launched,
}));
vi.mock(import('./control.ts'), async (original) => ({
  ...(await original()),
  instanceRoot: () => state.root,
}));
vi.mock(import('@agent-device/host-kit/file'), async (original) => {
  const actual = await original();
  return {
    ...actual,
    tryAcquireProcessLock: (params) => {
      const attempt = actual.tryAcquireProcessLock(params);
      if (!state.releaseFails || attempt.status !== 'acquired') return attempt;
      const release = async () => {
        await attempt.acquisition.release();
        throw new Error('release failed');
      };
      return { ...attempt, acquisition: { ...attempt.acquisition, release } };
    },
  };
});

const device = { platform: 'android', kind: 'simulator', id: 'apksim:d', name: 'd' } as const;
const name = 'dev.example';
const other = 'dev.other';
type Kind = 'none' | 'launched' | 'attached' | 'detached';
const url = 'example://item';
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
/** `close <package> --serial ...` without a session does not know the app of a session. */
const selectorClose = { positionals: [name], surface: 'app', execution: {} } as const;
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

const inUse = { code: 'DEVICE_IN_USE' };
const notOwned = { code: 'INVALID_ARGS' };
const refusedOpen = { ...inUse, details: { dispatched: 'no' } };
const stale = {
  code: 'DEVICE_IN_USE',
  details: { reason: 'android_apksim_attachment_stale', dispatched: 'no' },
};

let home: string;
let runtime: ReturnType<typeof createAndroidPlatformRuntime>;
const owners: Array<{ stop(): Promise<void> }> = [];

beforeEach(async () => {
  home = await fs.realpath(await mkdtempForTest('a'));
  state.root = path.join(home, '.apksim', 'run', 'd');
  await fs.mkdir(state.root, { recursive: true });
  state.releaseFails = false;
  runtime = createAndroidPlatformRuntime(androidRuntimeHost());
  vi.spyOn(androidCli, 'resolveAndroidCli').mockResolvedValue('/cli/android');
});
afterEach(async () => {
  await runtime.shutdown();
  for (const owner of owners.splice(0)) await owner.stop();
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

/** The control socket of an app that a process outside this daemon launched. */
async function startForeignApp(packageName = name) {
  const commands: string[] = [];
  const activity = `${packageName}/.Main`;
  const replies: Record<string, string> = {
    ping: 'pong',
    windows: JSON.stringify({ windows: [{ activity: null }, { activity }] }),
    am: `Status: ok\nActivity: ${activity}\n`,
  };
  const sockets = new Set<net.Socket>();
  const quit = Promise.withResolvers<void>();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      const command = data.toString().trim();
      commands.push(command);
      if (command === 'quit') quit.resolve();
      const reply = replies[command.split(' ')[0]!] ?? 'ok';
      socket.end(`OK ${reply.length}\n${reply}`);
    });
  });
  server.listen(path.join(state.root, 'control.sock'));
  await once(server, 'listening');
  const app = {
    quit: quit.promise,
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

type Operations = Awaited<ReturnType<typeof runtime.bind>>['operations'];
type OpenRequest = Parameters<NonNullable<Operations['openApplication']>>[0];

/** One request of a session. The daemon commits an open after it published the session. */
async function bound() {
  const { signal } = new AbortController();
  const binding = await runtime.bind({
    device,
    intent: { kind: 'ordinary' },
    scope: { signal, diagnostics: { emit: () => {} }, progress: { report: () => {} } },
  });
  const { operations } = binding;
  const openUncommitted = async (request: OpenRequest) =>
    await run(async () => await operations.openApplication!(request));
  return {
    openUncommitted,
    open: async (request: OpenRequest) => {
      const { commit, ...outcome } = await openUncommitted(request);
      commit?.();
      return outcome;
    },
    install: async (appPath: string) =>
      await run(
        async () => await operations.deployApp!({ app: name, appPath, replaceExisting: false }),
      ),
    tap: async () => await operations.tapPoint!(tap),
    close: async (request: Parameters<NonNullable<Operations['closeApplication']>>[0]) =>
      await run(async () => await operations.closeApplication!(request)),
    finalize: async (keepsApp = false) =>
      await operations.finalizeApplicationClose!({ ...finalize, keepsApp }),
    dispose: async () => await binding[Symbol.asyncDispose](),
  };
}

/** Opens an app. A close leaves a detached record of a foreign app and no record of a launched one. */
async function startRecorded(
  session: Awaited<ReturnType<typeof bound>>,
  kind: Kind,
  packageName = name,
) {
  const foreign = kind === 'attached' || kind === 'detached';
  let app = foreign ? await startForeignApp(packageName) : undefined;
  vi.spyOn(packages, 'prepareInstalledPackage').mockResolvedValue();
  launched.mockImplementation(() => {
    const stdout = new PassThrough();
    const wait = (async () => {
      app = await startForeignApp(packageName);
      stdout.write('DROIDSIM-RUN idle');
      await app.quit;
      await app.stop();
      return { exitCode: 0, stdout: '', stderr: '' };
    })();
    const child = { stdout, stderr: new PassThrough() };
    return { child: child as unknown as ExecBackgroundResult['child'], wait };
  });
  const opened = { target: packageName, positionals: [packageName], appBundleId: packageName };
  await session.open({ ...input, ...opened });
  if (kind === 'none' || kind === 'detached') await session.close({ ...close, ...opened });
  return app;
}

describe.skipIf(process.platform === 'win32')('an app that another process launched', () => {
  test('a plain open attaches, and only a close with a session app detaches', async () => {
    const app = await startForeignApp();
    const session = await bound();
    await expect(session.tap()).rejects.toMatchObject(inUse);
    expect(app.changes()).toEqual([]);

    // `alreadyForeground` advises a relaunch, which this app refuses.
    for (let attempt = 0; attempt < 2; attempt += 1)
      expect(await session.open(input)).toEqual({ appBundleId: name, timing: {} });
    await session.tap();
    await session.open({ ...input, target: url, positionals: [url] });
    expect(app.changes()).toEqual(['input tap 1 1', expect.stringContaining(url)]);

    await expect(session.close(selectorClose)).rejects.toMatchObject(inUse);
    await expect(session.close({ ...close, positionals: ['dev.other'] })).rejects.toMatchObject(
      inUse,
    );
    await session.finalize(true);
    await session.tap();

    // A close whose other cleanup failed runs again.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const closing = await bound();
      await closing.close(close);
      await closing.finalize();
      expect(await held()).toEqual([]);
      await expect(session.tap()).rejects.toMatchObject(inUse);
    }
    await app.stop();
    const restarted = await startForeignApp();
    await expect(session.close(selectorClose)).rejects.toMatchObject(inUse);
    expect([...app.changes().slice(2), ...restarted.changes()]).toEqual(['input tap 1 1']);
  });

  test.each([
    ['a relaunch', { relaunch: true }],
    ['launch arguments', { execution: { launchArgs: ['--window'] } }],
    ['cleared state', { execution: { clearAppState: true } }],
    ['another package', { target: 'dev.other', appBundleId: 'dev.other' }],
  ])('%s is refused before and after attaching', async (_name, change) => {
    const app = await startForeignApp();
    const session = await bound();
    await expect(session.open({ ...input, ...change })).rejects.toMatchObject(refusedOpen);
    expect(await held()).toEqual([]);
    await session.open(input);
    await expect(session.open({ ...input, ...change })).rejects.toMatchObject(refusedOpen);
    await session.tap();
    expect(app.changes()).toEqual(['input tap 1 1']);
  });

  test('an open refuses while the attached app is stopped, and attaches again after its owner restarts it', async () => {
    const first = await startForeignApp();
    const session = await bound();
    await session.open(input);
    await first.stop();
    await expect(session.tap()).rejects.toMatchObject({
      details: { reason: 'android_apksim_control_unavailable' },
    });
    const launch = vi.spyOn(ApksimProcesses.prototype, 'launch');
    const expectStopped = async () => {
      for (const change of [{}, { relaunch: true }, { positionals: [name, url] }])
        await expect(session.open({ ...input, ...change })).rejects.toMatchObject({
          ...inUse,
          details: { reason: 'android_apksim_attached_app_stopped', retriable: true },
        });
    };
    await expectStopped();
    // A killed app leaves its socket file with no listener.
    const socket = path.join(state.root, 'control.sock');
    const [attached] = await fs.readdir(path.join(home, '.apksim', (await held())[0]!));
    await fs.link(path.join(home, '.apksim', (await held())[0]!, attached!), socket);
    await expectStopped();
    await fs.unlink(socket);
    expect(launch).not.toHaveBeenCalled();

    const second = await startForeignApp();
    await expect(session.tap()).rejects.toMatchObject(stale);
    await session.open(input);
    await session.tap();
    expect(second.changes()).toEqual(['input tap 1 1']);
    expect(first.changes()).toEqual([]);
  });

  test.each([
    ['a URL', { target: url, positionals: [url] }],
    ['a package with a URL', { positionals: [name, url] }],
    ['a launch URL', { runtimeLaunchUrl: url }],
  ])('%s reaches only an app that an earlier open attached to', async (_name, change) => {
    const link = { ...input, ...change };
    const first = await startForeignApp();
    const session = await bound();
    await expect(session.open(link)).rejects.toMatchObject(inUse);
    expect(first.changes()).toEqual([]);
    await session.open(input);
    await session.open(link);
    expect(first.changes()).toEqual([expect.stringContaining(url)]);

    await first.stop();
    const second = await startForeignApp();
    await expect(session.open(link)).rejects.toMatchObject(inUse);
    expect(second.changes()).toEqual([]);
  });

  test('an open that the daemon does not commit keeps the earlier attachment', async () => {
    const first = await startForeignApp();
    const session = await bound();
    await session.open(input);
    await first.stop();
    const other = await startForeignApp('dev.other');
    const canceled = await bound();
    await canceled.openUncommitted({ ...input, target: 'dev.other', appBundleId: 'dev.other' });
    await expect(session.tap()).rejects.toMatchObject(stale);
    await canceled.dispose();
    await expect(session.tap()).rejects.toMatchObject(stale);
    await session.close(close);
    expect(await held()).toEqual([]);
    expect(other.changes()).toEqual([]);
  });

  test('a parent session keeps the app when a session that borrowed it closes', async () => {
    const app = await startForeignApp();
    const parent = await bound();
    await parent.open(input);
    const borrowed = await bound();
    await borrowed.open(input);
    await borrowed.finalize(true);
    await parent.tap();
    expect(app.changes()).toEqual(['input tap 1 1']);
    await parent.close(close);
    await parent.finalize();
    expect(await held()).toEqual([]);
  });

  test('an instance whose launch fits always attaches, and a longer path fails the binding', async () => {
    const rootIn = (length: number) => path.join(home, 'h'.repeat(length), '.apksim', 'run', 'd');
    let longest = 1;
    while (ownedEndpointFits(rootIn(longest + 1))) longest += 1;
    state.root = rootIn(longest + 1);
    await expect(bound()).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    state.root = rootIn(longest);
    await fs.mkdir(state.root, { recursive: true });
    await startForeignApp();
    const session = await bound();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await session.open(input);
      await session.close(close);
    }
  });

  test('daemon shutdown and the cleanup of a crashed daemon quit only launched apps', async () => {
    const app = await startForeignApp();
    const session = await bound();
    await session.open(input);
    // The cleanup of an older CLI quits every app it finds under .ad-.
    expect(await held()).toEqual([expect.not.stringMatching(/^\.ad-/)]);
    const attachedRoot = state.root;
    state.root = path.join(path.dirname(attachedRoot), 'launched');
    await fs.mkdir(state.root);
    const launched = await startForeignApp('dev.launched');
    registerApksimOwner(state.root, readCurrentOwnerIdentity());
    state.root = attachedRoot;
    await cleanupApksimForOwner({ env: { HOME: home }, cwd: home }, readCurrentOwnerIdentity());
    expect(await held()).toEqual([]);
    expect(launched.changes()).toEqual(['quit']);

    await session.finalize();
    await session.open(input);
    expect(await held()).toHaveLength(1);
    await runtime.shutdown();
    expect(await held()).toEqual([]);
    expect(app.changes()).toEqual([]);
  });

  test('an app that another daemon launches or launched stays with that daemon', async () => {
    const app = await startForeignApp();
    const session = await bound();
    // The other daemon registers its app only after the app answers.
    const release = reserveApksim(state.root);
    await expect(session.open(input)).rejects.toMatchObject({
      ...inUse,
      details: { retriable: true },
    });
    registerApksimOwner(state.root, { pid: 42, startTime: 'crashed' });
    await release();
    const links = await held();
    await expect(session.open(input)).rejects.toMatchObject(inUse);
    await expect(session.tap()).rejects.toMatchObject(inUse);
    expect(await held()).toEqual(links);
    expect(app.changes()).toEqual([]);
  });

  test.each<[Kind, string | undefined, string | undefined, string, object | undefined]>([
    // record, its app, the app that runs now, the app to close, refusal
    ['none', undefined, undefined, name, undefined],
    ['none', undefined, name, name, inUse],
    ['none', undefined, other, other, inUse],
    ['launched', name, name, name, undefined],
    ['launched', name, name, other, notOwned],
    ['launched', other, other, name, notOwned],
    ['attached', name, name, name, undefined],
    ['attached', name, other, name, undefined],
    ['attached', other, other, name, undefined],
    ['attached', name, name, other, inUse],
    ['attached', name, other, other, inUse],
    ['attached', other, other, other, inUse],
    ['attached', name, undefined, other, undefined],
    ['detached', name, name, name, undefined],
    ['detached', name, other, name, undefined],
    ['detached', other, other, name, undefined],
    ['detached', name, name, other, inUse],
    ['detached', name, other, other, inUse],
    ['detached', name, undefined, other, undefined],
  ])(
    'with a record that is %s (%s) while %s runs, a session of dev.example closes %s',
    async (kind, recorded, running, target, refusal) => {
      const session = await bound();
      let app = await startRecorded(session, kind, recorded);
      if (kind === 'none' || running !== recorded) {
        await app?.stop();
        app = running === undefined ? undefined : await startForeignApp(running);
      }
      const closing = session.close({ ...close, positionals: [target] });
      if (refusal) await expect(closing).rejects.toMatchObject(refusal);
      else await closing;
      expect(app?.changes() ?? []).toEqual(kind === 'launched' && !refusal ? ['quit'] : []);
    },
  );

  test('a session closes on the retry after a canceled switch to a launched app', async () => {
    const session = await bound();
    const app = await startRecorded(session, 'launched', other);
    // The daemon passes the app of the session, and finalizes a refused bare close without `keepsApp`.
    const bare = { ...close, positionals: [name] };
    await expect(session.close(bare)).rejects.toMatchObject(notOwned);
    await session.finalize();
    expect(app!.changes()).toEqual(['quit']);
    await session.close(bare);
  });

  test('stopping the app of a session does not let a later stop claim another running app', async () => {
    const session = await bound();
    await (await startRecorded(session, 'attached', name))!.stop();
    const later = await startForeignApp(other);
    await session.close({ ...close, positionals: [name] });
    await expect(session.close({ ...close, positionals: [other] })).rejects.toMatchObject(inUse);
    await session.close({ ...close, positionals: [name] });
    expect(later.changes()).toEqual([]);
  });

  test('a launch or an install changes nothing while another daemon holds the instance', async () => {
    const vacate = vi.spyOn(ApksimProcesses.prototype, 'vacate');
    const session = await bound();
    const release = reserveApksim(state.root);
    await expect(session.open(input)).rejects.toMatchObject({
      ...inUse,
      details: { retriable: true, dispatched: 'no' },
    });
    const appPath = path.join(home, 'app.apk');
    const manifest = Buffer.from(`<manifest package="${name}"/>`);
    await fs.writeFile(
      appPath,
      buildStoredZipArchive(new Map([['AndroidManifest.xml', manifest]])),
    );
    await expect(session.install(appPath)).rejects.toMatchObject({
      ...inUse,
      details: { retriable: true, dispatched: 'no' },
    });
    expect(vacate).not.toHaveBeenCalled();
    await release();
    await session.dispose();

    const processes = new ApksimProcesses();
    await processes.reserved('d', async () => {
      await expect(session.open(input)).rejects.toMatchObject(refusedOpen);
      // Its owner can start the app while a launch prepares the package.
      const app = await startForeignApp();
      const { signal } = new AbortController();
      const control = async () => Buffer.from('pong');
      await expect(
        processes.launch('/nonexistent/android', 'd', name, [], control, signal),
      ).rejects.toMatchObject(inUse);
      expect(app.changes()).toEqual([]);
    });
  });

  test('an attach whose reservation cannot be given back leaves no link', async () => {
    const app = await startForeignApp();
    const session = await bound();
    state.releaseFails = true;
    await expect(session.open(input)).rejects.toThrow('release failed');
    expect(await held()).toEqual([]);
    await expect(session.tap()).rejects.toMatchObject(inUse);
    expect(app.changes()).toEqual([]);
  });
});
