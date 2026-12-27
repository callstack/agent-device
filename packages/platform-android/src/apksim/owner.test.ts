import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { cleanupApksimForOwner, registerApksimOwner, reserveApksim } from './owner.ts';

test.skipIf(process.platform === 'win32')(
  'cleanup requires the same daemon lifetime and the registered socket',
  async () => {
    const base = await fs.realpath(await mkdtempForTest('a'));
    const home = path.join(base, 'p', 'h');
    const host = { env: { HOME: home }, cwd: home };
    const root = path.join(home, '.apksim', 'run', 'd');
    const socketPath = path.join(root, 'control.sock');
    const owner = { pid: 42, startTime: 'start' };
    const requests: string[] = [];
    const server = net.createServer((socket) => {
      socket.on('data', (data) => {
        requests.push(data.toString());
        socket.end(requests.length === 1 ? 'ERR busy\n' : 'OK 3\nbye');
      });
    });
    try {
      await fs.mkdir(root, { recursive: true });
      server.listen(socketPath);
      await once(server, 'listening');
      const registration = registerApksimOwner(root, owner);
      const ancestor = path.join(base, 'c');
      const alias = path.join(base, 'a');
      await fs.symlink(path.dirname(home), ancestor);
      await fs.symlink(home, alias);
      for (const unsafe of [path.join(ancestor, 'h'), alias + '/', 'relative']) {
        await expect(
          cleanupApksimForOwner({ ...host, env: { HOME: unsafe } }, owner),
        ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
      }
      expect(requests).toEqual([]);
      const storage = path.join(home, '.apksim');
      const marker = (await fs.readdir(storage)).find((name) => name.startsWith('.ad-'))!;
      for (const component of [path.dirname(home), home, storage, path.join(storage, marker)]) {
        const mode = (await fs.stat(component)).mode & 0o777;
        await fs.chmod(component, mode | 0o020);
        await expect(cleanupApksimForOwner(host, owner)).rejects.toMatchObject({
          code: 'COMMAND_FAILED',
        });
        await fs.chmod(component, mode);
      }
      await fs.rename(storage, storage + '.moved');
      await fs.symlink(storage + '.moved', storage);
      await expect(cleanupApksimForOwner(host, owner)).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
      });
      await fs.unlink(storage);
      await fs.rename(storage + '.moved', storage);
      expect(requests).toEqual([]);
      await cleanupApksimForOwner(host, { ...owner, startTime: 'other' });
      await cleanupApksimForOwner(host, { ...owner, pid: 43 });
      await fs.rename(socketPath, socketPath + '.old');
      server.close();
      await once(server, 'close');
      server.listen(socketPath);
      await once(server, 'listening');
      await cleanupApksimForOwner(host, owner);
      expect(requests).toEqual([]);
      await fs.unlink(socketPath + '.old');
      expect(registration.current()).toBe(false);
      await registration.release();
      registerApksimOwner(root, owner);
      await expect(cleanupApksimForOwner(host, owner)).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
      });
      await cleanupApksimForOwner(host, owner);
      await cleanupApksimForOwner(host, owner);
      expect(requests).toEqual(['quit\n', 'quit\n']);
      expect(await fs.readdir(root)).toEqual(['control.sock']);
    } finally {
      server.close();
      await fs.rm(base, { recursive: true, force: true });
    }
  },
);

test.each(['demo.reclaim', 'demo.instance', 'demo.instance.reclaim'])(
  'a reservation of %s does not block demo',
  async (other) => {
    const run = path.join(await mkdtempForTest('a'), '.apksim', 'run');
    const releases = [other, 'demo'].map((name) => reserveApksim(path.join(run, name)));
    for (const release of releases) await release();
  },
);
