import { createHash } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import type { Duplex } from 'node:stream';
import { closeLoopbackServer } from '@agent-device/test-kit';

// Minimal RFC 6455 decode for one small (<126 byte) masked client text frame; enough for the
// single broadcast message this suite sends without adding a websocket-server dependency.
function decodeMaskedTextFrame(frame: Buffer): string | null {
  if (frame.length < 6) return null;
  const opcode = frame[0]! & 0x0f;
  if (opcode !== 0x1) return null;
  const length = frame[1]! & 0x7f;
  if (length > 125 || frame.length < 6 + length) return null;
  const mask = frame.subarray(2, 6);
  const payload = Buffer.from(frame.subarray(6, 6 + length));
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = payload[i]! ^ mask[i % 4]!;
  }
  return payload.toString('utf8');
}

export function createMetroReloadTestServer(options: {
  onReload: RequestListener;
  acceptMessageUpgrade?: boolean;
  /** The server's answer to `getpeers`; without it the request gets no answer. */
  peers?: { version?: number; result?: Record<string, unknown>; error?: string };
  inspectorTargets?: unknown[];
}) {
  const acceptMessageUpgrade = options.acceptMessageUpgrade ?? true;
  const upgradePaths: string[] = [];
  const receivedMessages: string[] = [];
  const upgradedSockets = new Set<Duplex>();

  const server = createServer((req, res) => {
    if (req.url === '/reload') {
      options.onReload(req, res);
      return;
    }
    if (req.url === '/json/list' && options.inspectorTargets) {
      res.end(JSON.stringify(options.inspectorTargets));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  server.on('upgrade', (req, socket) => {
    upgradePaths.push(req.url ?? '');
    if (!acceptMessageUpgrade || req.url !== '/message') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // Upgraded sockets leave the server's connection tracking; keep them for teardown.
    upgradedSockets.add(socket);
    socket.on('close', () => upgradedSockets.delete(socket));
    const key = req.headers['sec-websocket-key'] ?? '';
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', (frame: Buffer) => {
      const text = decodeMaskedTextFrame(frame);
      if (!text) return;
      const { method, id } = JSON.parse(text);
      if (method !== 'getpeers') receivedMessages.push(text);
      else if (options.peers) {
        const reply = Buffer.from(JSON.stringify({ version: 2, id, ...options.peers }));
        socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
      }
    });
  });

  const close = async (): Promise<void> => {
    for (const socket of upgradedSockets) {
      socket.destroy();
    }
    await closeLoopbackServer(server);
  };

  return { server, upgradePaths, receivedMessages, close };
}
