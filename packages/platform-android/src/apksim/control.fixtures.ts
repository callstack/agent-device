import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { apksimControl } from './control.ts';

/** The error a control command throws when APKSim answers with `reply`, such as `ERR busy\n`. */
export async function controlFailure(reply: string): Promise<unknown> {
  const root = await mkdtempForTest('ad-reply-');
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('data', () => undefined);
    socket.on('end', () => socket.end(reply));
  });
  try {
    server.listen(path.join(root, 'control.sock'));
    await once(server, 'listening');
    return await apksimControl(root)('ping').then(
      () => new Error('APKSim accepted the command.'),
      (error: unknown) => error,
    );
  } finally {
    server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
