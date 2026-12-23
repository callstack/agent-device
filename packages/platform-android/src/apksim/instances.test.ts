import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { listApksimInstances } from './instances.ts';

function createScope(signal = new AbortController().signal) {
  const emit = vi.fn<PlatformRequestScope['diagnostics']['emit']>();
  return { signal, diagnostics: { emit }, progress: { report: () => undefined } };
}

async function createHome() {
  const home = await fs.realpath(await mkdtempForTest('ad-'));
  onTestFinished(async () => await fs.rm(home, { recursive: true, force: true }));
  return home;
}

async function createInstance(home: string, name: string) {
  const root = path.join(home, '.apksim', 'run', name);
  await fs.mkdir(root, { recursive: true });
  return root;
}

/** Accepts commands at the instance's control socket. Without a reply, the engine hangs. */
async function listen(root: string, reply?: string) {
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      commands.push(data.toString());
      if (reply !== undefined) socket.end(reply);
    });
  });
  server.listen(path.join(root, 'control.sock'));
  await once(server, 'listening');
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { server, commands };
}

const row = (name: string, booted: boolean) => ({
  platform: 'android',
  id: 'apksim:' + name,
  name,
  kind: 'simulator',
  target: 'mobile',
  booted,
});

describe.skipIf(process.platform === 'win32')('listApksimInstances', () => {
  test('reports an instance as booted only when it answers pong, and sends only ping', async () => {
    const home = await createHome();
    const live = await listen(await createInstance(home, 'live'), 'OK 5\npong\n');
    const hung = await listen(await createInstance(home, 'hung'));
    await listen(await createInstance(home, 'refusing'), 'ERR busy\n');
    await listen(await createInstance(home, 'garbled'), 'OK 4\nnope');
    await createInstance(home, 'stopped');
    const staleRoot = await createInstance(home, 'stale');
    const stale = await listen(staleRoot);
    // The hard link keeps the socket entry after its listener closes, as a killed engine does.
    await fs.link(path.join(staleRoot, 'control.sock'), path.join(staleRoot, 'kept'));
    stale.server.close();
    await once(stale.server, 'close');
    await fs.rename(path.join(staleRoot, 'kept'), path.join(staleRoot, 'control.sock'));
    await fs.writeFile(path.join(await createInstance(home, 'file'), 'control.sock'), '');

    const scope = createScope();
    expect(await listApksimInstances(home, scope)).toEqual([
      row('file', false),
      row('garbled', false),
      row('hung', false),
      row('live', true),
      row('refusing', false),
      row('stale', false),
      row('stopped', false),
    ]);
    expect(live.commands).toEqual(['ping\n']);
    expect(hung.commands).toEqual(['ping\n']);
    expect(scope.diagnostics.emit).not.toHaveBeenCalled();
  });

  test('skips entries that --serial cannot select or another user can replace', async () => {
    const home = await createHome();
    const demo = await createInstance(home, 'demo');
    // A name whose control.sock fits on macOS and Linux, while the daemon's longer link to it does not.
    const fitting = 102 - Buffer.byteLength(path.join(home, '.apksim', 'run', '/control.sock'));
    for (const name of ['5555', 'with space', '-flag', 'x'.repeat(110), 'y'.repeat(fitting)])
      await createInstance(home, name);
    await fs.chmod(await createInstance(home, 'shared'), 0o777);
    await fs.symlink(demo, path.join(path.dirname(demo), 'link'));
    await fs.writeFile(path.join(path.dirname(demo), 'file'), '');

    expect(await listApksimInstances(home, createScope())).toEqual([row('demo', false)]);
  });

  test('lists an instance whose launch link takes the last byte that fits', async () => {
    const base = await createHome();
    const longest = process.platform === 'linux' ? 107 : 103;
    const link = path.join(base, '/', '.apksim', '.ad-' + '0'.repeat(24), 'd');
    const home = path.join(base, 'h'.repeat(longest - link.length - 1));
    await createInstance(home, 'd');
    expect(await listApksimInstances(home, createScope())).toEqual([row('d', false)]);
  });

  test('does not contact an instance outside the allowed serials', async () => {
    const home = await createHome();
    const other = await listen(await createInstance(home, 'other'), 'OK 5\npong\n');
    await createInstance(home, 'demo');

    expect(await listApksimInstances(home, createScope(), new Set(['apksim:demo']))).toEqual([
      row('demo', false),
    ]);
    expect(other.commands).toEqual([]);
  });

  test('returns no instances and stays silent when APKSim was never used', async () => {
    const home = await createHome();
    await fs.chmod(home, 0o777);
    const scope = createScope();
    expect(await listApksimInstances(home, scope)).toEqual([]);
    expect(scope.diagnostics.emit).not.toHaveBeenCalled();
    await fs.chmod(home, 0o700);
    await fs.mkdir(path.join(home, '.apksim'));
    expect(await listApksimInstances(home, scope)).toEqual([]);
    expect(scope.diagnostics.emit).not.toHaveBeenCalled();
  });

  test('reads no storage and sends no ping when the host names no home', async () => {
    const home = await createHome();
    const live = await listen(await createInstance(home, 'live'), 'OK 5\npong\n');
    expect(await listApksimInstances(undefined, createScope())).toEqual([]);
    expect(live.commands).toEqual([]);
  });

  test('leaves out an instance it cannot read and keeps the others', async () => {
    const home = await createHome();
    await listen(await createInstance(home, 'live'), 'OK 5\npong\n');
    const locked = await createInstance(home, 'locked');
    await fs.chmod(locked, 0o000);
    onTestFinished(async () => await fs.chmod(locked, 0o700));
    const scope = createScope();
    expect(await listApksimInstances(home, scope)).toEqual([row('live', true)]);
    expect(scope.diagnostics.emit).not.toHaveBeenCalled();
  });

  test.each(['replaceable', 'linked', 'not a directory'])(
    'warns and returns no instances when the storage is %s',
    async (damage) => {
      const home = await createHome();
      await createInstance(home, 'demo');
      const run = path.join(home, '.apksim', 'run');
      if (damage === 'replaceable') await fs.chmod(run, 0o777);
      else {
        await fs.rename(run, run + '.moved');
        if (damage === 'linked') await fs.symlink(run + '.moved', run);
        else await fs.writeFile(run, '');
      }
      const scope = createScope();
      expect(await listApksimInstances(home, scope)).toEqual([]);
      expect(scope.diagnostics.emit).toHaveBeenCalledExactlyOnceWith({
        level: 'warn',
        phase: 'android_apksim_inventory_failed',
        data: { code: 'COMMAND_FAILED' },
      });
    },
  );

  test('rejects with the cancellation of the request', async () => {
    const home = await createHome();
    await listen(await createInstance(home, 'hung'));
    const controller = new AbortController();
    const pending = listApksimInstances(home, createScope(controller.signal));
    controller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
  });
});
