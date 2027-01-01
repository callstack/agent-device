import type { MetroReloadEndpoints } from './metro-reload-endpoints.ts';

const PEERS_TIMEOUT_MS = 500;
const PEERS_REQUEST = { version: 2, method: 'getpeers', target: 'server', id: 'agent-device' };

/**
 * Whether the dev server clearly answers that no app can receive a reload: its message socket, which
 * carries every reload, has no peer, and it lists no debuggable app. An error or no answer is not that
 * answer: the React Native community server fails the request when it has a peer, and Re.Pack ignores it.
 */
export async function hasNoConnectedApp(endpoints: MetroReloadEndpoints): Promise<boolean> {
  try {
    if (!(await answersNoPeers(endpoints.messageSocketUrl))) return false;
    // The inspector module needs a global WebSocket to load, which an answer has just proven.
    const { listMetroInspectorTargets } = await import('../react-devtools/metro-inspector.ts');
    return (await listMetroInspectorTargets(endpoints.serverUrl)).length === 0;
  } catch {
    return false;
  }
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
    socket.addEventListener('open', () => socket.send(JSON.stringify(PEERS_REQUEST)));
    socket.addEventListener('message', ({ data }) => {
      try {
        const { version, id, error, result } = JSON.parse(String(data));
        if (id !== PEERS_REQUEST.id) return;
        settle(version === 2 && error === undefined && JSON.stringify(result) === '{}');
      } catch {
        settle(false);
      }
    });
    // A failed connection closes too.
    socket.addEventListener('close', () => settle(false));
  });
}
