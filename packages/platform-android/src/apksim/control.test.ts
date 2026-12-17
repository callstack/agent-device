import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { expect, test } from 'vitest';
import { mkdtempForTest } from '../__tests__/test-utils/tmp-dir.ts';
import { apksimControl, apksimInstance } from './control.ts';

async function exchange(chunks: Array<string | Buffer>) {
  const root = await mkdtempForTest('ad-sock-');
  let request = '';
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    // The client may close before the last chunk, as it does on an ERR reply.
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      request += data.toString();
    });
    socket.on('end', () => {
      const write = () => {
        const chunk = chunks.shift();
        if (chunk === undefined) socket.end();
        else socket.write(chunk, () => setImmediate(write));
      };
      write();
    });
  });
  try {
    server.listen(path.join(root, 'control.sock'));
    await once(server, 'listening');
    return await apksimControl(root)('screenshot');
  } finally {
    server.close();
    await fs.rm(root, { recursive: true, force: true });
    expect(request).toBe('screenshot\n');
  }
}

test.skipIf(process.platform === 'win32')(
  'half closes the command and reads a split byte-counted binary frame',
  async () => {
    const png = Buffer.from([137, 80, 78, 71, 0, 10, 255]);
    expect(await exchange(['O', 'K 7', '\n', png.subarray(0, 2), png.subarray(2)])).toEqual(png);
    expect(await exchange(['OK 0\n'])).toHaveLength(0);
  },
);

test.skipIf(process.platform === 'win32')(
  'redacts ERR payloads and bounds malformed or truncated frames',
  async () => {
    const reply = 'ERR input: java.lang.IllegalArgumentException: private text 雪\n';
    for (const chunks of [[reply], ['E', 'RR', ' ', reply.slice(4)], [reply.trimEnd()]]) {
      await expect(exchange(chunks)).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        message: 'apksim rejected the command.',
        details: { reason: 'android_apksim_command_rejected', dispatched: 'unknown' },
      });
    }
    for (const frame of [
      'OK 0',
      'ERR',
      'OK 4\nx',
      'OK 1\nxx',
      'OK -2\n',
      'BAD 0\n',
      'OK 999999999\n',
      'x'.repeat(64),
    ]) {
      await expect(exchange([frame])).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        message: 'Invalid or incomplete apksim control response.',
      });
    }
  },
);

test('rejects path traversal and multiple commands before connecting', async () => {
  for (const name of ['..', '../other', 'a/b', '', '--fresh'])
    expect(() => apksimInstance('apksim:' + name)).toThrow();
  expect(apksimInstance(' apksim:demo ')).toBe('demo');
  expect(apksimInstance(' apksim:5555 ')).toBeUndefined();
  expect(apksimInstance('emulator-5554')).toBeUndefined();
  await expect(apksimControl('/tmp/no-socket')('ping\nquit')).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
});
