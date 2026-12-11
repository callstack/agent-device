import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';

const { order } = vi.hoisted(() => ({ order: [] as string[] }));

vi.mock('../daemon-client-plugin-sync.ts', () => ({
  preparePluginsBeforeLaunch: vi.fn(async () => {
    order.push('sync');
  }),
}));

vi.mock('../daemon-client-startup.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-client-startup.ts')>()),
  // Records the launch, then stops before any spawn.
  startLocalDaemon: vi.fn(async () => {
    order.push('start');
    throw new Error('launch stopped by the test');
  }),
}));

import { preparePluginsBeforeLaunch } from '../daemon-client-plugin-sync.ts';
import { withEnsuredDaemon } from '../daemon-client-ensuring.ts';
import * as ensureModule from '../daemon-client-ensure.ts';
import type { sendToDaemon } from '../index.ts';

afterEach(() => {
  order.length = 0;
  vi.restoreAllMocks();
});

function request(command: string): Parameters<typeof sendToDaemon>[0] {
  return {
    session: 'default',
    command,
    positionals: [],
    flags: { stateDir: mkdtempForTestSync('plugin-sync-ensure-') },
  } as Parameters<typeof sendToDaemon>[0];
}

function ensuringTransport() {
  vi.spyOn(ensureModule, 'ensureDaemon').mockImplementation(async (_options, _host, launch) => {
    order.push(launch?.preparePlugins === false ? 'ensure' : 'ensure with preparation');
    return undefined as never;
  });
  return withEnsuredDaemon(async (req) => {
    order.push(`send ${req.command}`);
    return { ok: true, data: {} };
  });
}

test('a request that may load plugins syncs them before the daemon is ensured', async () => {
  await ensuringTransport()(request('snapshot'));
  assert.deepEqual(order, ['sync', 'ensure', 'send snapshot']);
});

test('teardown and unknown commands keep the committed selection', async () => {
  await ensuringTransport()(request('close'));
  await ensuringTransport()(request('snapshto'));
  assert.deepEqual(order, ['ensure', 'send close', 'ensure', 'send snapshto']);
});

test('cancelling during the sync settles the caller and starts no daemon', async () => {
  vi.mocked(preparePluginsBeforeLaunch).mockImplementationOnce(() => new Promise(() => {}));
  const controller = new AbortController();
  const sending = ensuringTransport()(request('snapshot'), { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();

  await assert.rejects(sending);
  assert.deepEqual(order, []);
});

test('a requestless SDK ensure prepares plugins before it starts a daemon', async () => {
  const stateDir = mkdtempForTestSync('plugin-sync-sdk-');
  await assert.rejects(ensureModule.ensureDaemon({ stateDir }), /launch stopped by the test/);
  assert.deepEqual(order, ['sync', 'start']);
});

test('an earlier exempt request does not suppress the next eligible one', async () => {
  const transport = ensuringTransport();
  const flags = request('close').flags;
  await transport({ ...request('close'), flags });
  await transport({ ...request('snapshot'), flags });
  assert.deepEqual(order, ['ensure', 'send close', 'sync', 'send snapshot']);
});
