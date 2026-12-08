import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

type Frame = { opcode: number; payload: Buffer };

function readFrame(buffer: Buffer): { frame: Frame; rest: Buffer } | null {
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
    frame: { opcode: buffer[0]! & 0x0f, payload },
    rest: buffer.subarray(offset + 4 + length),
  };
}

function textFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const header =
    payload.length < 126
      ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

/**
 * Loopback inspector endpoint: `respond` answers each call, and `/json/list` lists the targets
 * `listTargets` builds for the port the server got.
 */
export async function inspectorServer(
  respond: (message: {
    id: number;
    method: string;
    params: { expression: string } & Record<string, unknown>;
  }) => unknown,
  listTargets: (port: number) => unknown[] = () => [],
) {
  const sockets = new Set<Duplex>();
  const origins: Array<string | undefined> = [];
  let port = 0;
  const server = createServer((req, res) => {
    if (req.url === '/json/list') res.setHeader('content-type', 'application/json');
    res.end(req.url === '/json/list' ? JSON.stringify(listTargets(port)) : '');
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    sockets.add(socket);
    origins.push(req.headers.origin);
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (let read = readFrame(pending); read; read = readFrame(pending)) {
        pending = read.rest;
        if (read.frame.opcode === 0x8) {
          socket.end();
          return;
        }
        const message = JSON.parse(read.frame.payload.toString('utf8'));
        const reply = respond(message);
        if (reply !== undefined)
          socket.write(textFrame(JSON.stringify({ id: message.id, ...(reply as object) })));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  port = address.port;
  return {
    url: `ws://127.0.0.1:${address.port}/inspector/debug?page=1`,
    port: address.port,
    origins,
    /** Sends a notification, as the runtime does for `Network` events. */
    push: (message: object) => {
      for (const socket of sockets) socket.write(textFrame(JSON.stringify(message)));
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    },
  };
}
