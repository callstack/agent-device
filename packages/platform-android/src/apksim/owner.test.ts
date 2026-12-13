import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { cleanupApksimForOwner, registerApksimOwner } from './owner.ts';

test('cleanup requires the same daemon lifetime and the registered socket', async () => {
  const home = await mkdtempForTest('ad-');
  const host = { env: { HOME: home }, cwd: home };
  const root = path.join(home, '.apksim', 'run', 'demo');
  const socketPath = path.join(root, 'control.sock');
  const owner = { pid: 42, startTime: 'start' };
  const requests: string[] = [];
  const server = net.createServer((socket) => {
    socket.on('data', (data) => {
      requests.push(data.toString());
      socket.end('OK 3\nbye');
    });
  });
  try {
    await fs.mkdir(root, { recursive: true });
    server.listen(socketPath);
    await once(server, 'listening');
    const release = registerApksimOwner(root, owner);
    await cleanupApksimForOwner(host, { ...owner, startTime: 'other' });
    await cleanupApksimForOwner(host, { ...owner, pid: 43 });
    server.close();
    await once(server, 'close');
    server.listen(socketPath);
    await once(server, 'listening');
    await cleanupApksimForOwner(host, owner);
    expect(requests).toEqual([]);
    await release();
    registerApksimOwner(root, owner);
    await cleanupApksimForOwner(host, owner);
    await cleanupApksimForOwner(host, owner);
    expect(requests).toEqual(['quit\n']);
    expect(await fs.readdir(root)).toEqual(['control.sock']);
  } finally {
    server.close();
    await fs.rm(home, { recursive: true, force: true });
  }
});
