import { isRecord } from '@agent-device/kernel/record';
import { listMetroInspectorTargets } from '../react-devtools/metro-inspector.ts';
import type { MetroReloadEndpoints } from './metro-reload-endpoints.ts';

const PEERS_TIMEOUT_MS = 500;
const PEERS_REQUEST_ID = 'agent-device-peers';

/**
 * Whether the dev server clearly answers that no app can receive a reload: its message socket, which
 * carries every reload, has no peer, and it lists no debuggable app. An error or no answer is not that
 * answer: the React Native community server fails the request when it has a peer, and Re.Pack ignores it.
 */
export async function hasNoConnectedApp(endpoints: MetroReloadEndpoints): Promise<boolean> {
  if (!(await answersNoPeers(endpoints.messageSocketUrl))) return false;
  const targets = await listMetroInspectorTargets(new URL('.', endpoints.reloadUrl)).catch(
    () => undefined,
  );
  return targets?.length === 0;
}

async function answersNoPeers(messageSocketUrl: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = new WebSocket(messageSocketUrl);
    const settle = (noPeers: boolean): void => {
      clearTimeout(timer);
      socket.close();
      resolve(noPeers);
    };
    const timer = setTimeout(() => settle(false), PEERS_TIMEOUT_MS);
    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({ version: 2, method: 'getpeers', target: 'server', id: PEERS_REQUEST_ID }),
      );
    });
    socket.addEventListener('message', ({ data }) => {
      const reply = parseReply(data);
      if (reply?.id !== PEERS_REQUEST_ID) return;
      settle(isRecord(reply.result) && Object.keys(reply.result).length === 0);
    });
    socket.addEventListener('error', () => settle(false));
    socket.addEventListener('close', () => settle(false));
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
