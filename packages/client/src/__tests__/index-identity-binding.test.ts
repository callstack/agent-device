import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { createAgentDeviceClient } from '../index.ts';

const { order, gate, sentUrls } = vi.hoisted(() => ({
  order: [] as string[],
  gate: { stall: false, release: undefined as (() => void) | undefined },
  sentUrls: [] as Array<string | null>,
}));

// The client package does not depend on the plugin store, so this suite mocks the resolver seam:
// the resolver records its host at creation and caches one resolution per client, and the
// resolver's real caching and home reading stay covered in the daemon-client suite.
vi.mock('@agent-device/daemon-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/daemon-client')>();
  return {
    ...actual,
    createDaemonTransport: vi.fn(
      () =>
        async (req: { flags?: { daemonBaseUrl?: string } }) => {
          order.push('send');
          sentUrls.push(req.flags?.daemonBaseUrl ?? null);
          return { ok: true, data: {} };
        },
    ),
    createIdentityReaderResolver: vi.fn((host: { env: NodeJS.ProcessEnv }) => {
      order.push(`resolver:${host.env.AGENT_DEVICE_HOME ?? ''}`);
      let resolving: Promise<unknown> | undefined;
      return {
        resolve: () =>
          (resolving ??= (async () => {
            order.push('resolve');
            if (gate.stall) {
              await new Promise<void>((resolve) => {
                gate.release = resolve;
              });
            }
            return undefined;
          })()),
      };
    }),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  order.length = 0;
  sentUrls.length = 0;
  gate.stall = false;
  gate.release = undefined;
});

const localClient = () =>
  createAgentDeviceClient(
    {},
    { host: createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/sdk-home' } }) },
  );

// The client resolves its own home before its first local request — once per client — and never
// resolves for a remote request or an embedder's transport.
test('the SDK client resolves its own home before its first local request, once', async () => {
  const client = localClient();

  await client.sessions.list();
  await client.sessions.list();

  assert.deepEqual(order, ['resolver:/sdk-home', 'resolve', 'send', 'send']);
});

test('a remote request never resolves the reader', async () => {
  const host = createTestHostEnvironment({
    env: { AGENT_DEVICE_HOME: '/sdk-home', AGENT_DEVICE_DAEMON_BASE_URL: 'http://127.0.0.1:9' },
  });
  const client = createAgentDeviceClient({}, { host });

  await client.sessions.list();

  assert.deepEqual(order, ['resolver:/sdk-home', 'send']);
});

// A remote named only by the client config still skips resolution, and the transport receives it.
test('a config-only remote request skips resolution and the transport receives the URL', async () => {
  const client = createAgentDeviceClient(
    { daemonBaseUrl: 'http://127.0.0.1:9' },
    { host: createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/sdk-home' } }) },
  );

  await client.sessions.list();

  assert.deepEqual(order, ['resolver:/sdk-home', 'send']);
  assert.deepEqual(sentUrls, ['http://127.0.0.1:9'], 'the transport received the config URL');
});

test("an embedder transport is the embedder's: no resolution rides it", async () => {
  const host = createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/sdk-home' } });
  const client = createAgentDeviceClient(
    {},
    {
      host,
      transport: async () => {
        order.push('custom-send');
        return { ok: true, data: {} };
      },
    },
  );

  await client.sessions.list();

  assert.deepEqual(order, ['resolver:/sdk-home', 'custom-send']);
});

// The caller's wait releases at cancel, and a resolution that answers late never sends.
test('a request canceled during resolution never sends when the resolution answers late', async () => {
  gate.stall = true;
  const client = localClient();
  const controller = new AbortController();
  const rejection = client.sessions
    .list({ signal: controller.signal })
    .catch((error: unknown) => error);
  await vi.waitFor(() => assert.ok(order.includes('resolve')));

  controller.abort();
  assert.ok((await rejection) instanceof Error, 'the caller rejects with the typed cancellation');

  gate.release?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(!order.includes('send'), 'the canceled request never reached the transport');
});
