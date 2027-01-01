import { isRecord } from '@agent-device/kernel/record';
import { listMetroInspectorTargets } from '../react-devtools/metro-inspector.ts';
import type { MetroReloadEndpoints } from './metro-reload-endpoints.ts';

const PEERS_TIMEOUT_MS = 500;
const PEERS_REQUEST_ID = 'agent-device-peers';

export type MetroAppConnection = 'connected' | 'none' | 'unknown';

/**
 * Whether an app can receive a reload from this dev server. Every dev server sends the reload to the
 * peers of its message socket, so only an explicitly empty peer list, with no debuggable app either,
 * counts as `none`. The React Native community server answers with an error when it has a peer, and
 * Re.Pack does not answer: both are `unknown`.
 */
export async function readMetroAppConnection(
  endpoints: MetroReloadEndpoints,
): Promise<MetroAppConnection> {
  const peers = await countMessageSocketPeers(endpoints.messageSocketUrl);
  if (peers === undefined) return 'unknown';
  if (peers > 0) return 'connected';
  try {
    const targets = await listMetroInspectorTargets(new URL('.', endpoints.reloadUrl));
    return targets.length === 0 ? 'none' : 'unknown';
  } catch {
    return 'unknown';
  }
}

async function countMessageSocketPeers(messageSocketUrl: string): Promise<number | undefined> {
  return await new Promise((resolve) => {
    const socket = new WebSocket(messageSocketUrl);
    const settle = (peers?: number): void => {
      clearTimeout(timer);
      socket.close();
      resolve(peers);
    };
    const timer = setTimeout(settle, PEERS_TIMEOUT_MS);
    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({ version: 2, method: 'getpeers', target: 'server', id: PEERS_REQUEST_ID }),
      );
    });
    socket.addEventListener('message', ({ data }) => {
      const reply = parseReply(data);
      if (reply?.id !== PEERS_REQUEST_ID) return;
      settle(isRecord(reply.result) ? Object.keys(reply.result).length : undefined);
    });
    socket.addEventListener('error', () => settle());
    socket.addEventListener('close', () => settle());
  });
}

function parseReply(data: unknown): Record<string, unknown> | undefined {
  try {
    const reply: unknown = JSON.parse(String(data));
    return isRecord(reply) ? reply : undefined;
  } catch {
    return undefined;
  }
}
