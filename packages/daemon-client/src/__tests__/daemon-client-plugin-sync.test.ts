import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';

const { order } = vi.hoisted(() => ({ order: [] as string[] }));

vi.mock('../daemon-client-plugin-sync.ts', () => ({
  syncPluginsBeforeLaunch: vi.fn(async () => {
    order.push('sync');
  }),
}));

import { withEnsuredDaemon } from '../daemon-client-ensuring.ts';
import * as ensureModule from '../daemon-client-ensure.ts';
import type { sendToDaemon } from '../index.ts';

afterEach(() => {
  order.length = 0;
  vi.restoreAllMocks();
});

async function send(command: string, positionals: string[] = []) {
  vi.spyOn(ensureModule, 'ensureDaemon').mockImplementation(async () => {
    order.push('ensure');
    return undefined as never;
  });
  const ensuring = withEnsuredDaemon(async (req) => {
    order.push(`send ${req.command}`);
    return { ok: true, data: {} };
  });
  await ensuring({
    session: 'default',
    command,
    positionals,
    flags: { stateDir: mkdtempForTestSync('plugin-sync-ensure-') },
  } as Parameters<typeof sendToDaemon>[0]);
}

test('a request that may load plugins syncs them before the daemon is ensured', async () => {
  await send('snapshot');
  assert.deepEqual(order, ['sync', 'ensure', 'send snapshot']);
});

test('teardown and unknown commands keep the committed selection', async () => {
  await send('close');
  await send('snapshto');
  assert.deepEqual(order, ['ensure', 'send close', 'ensure', 'send snapshto']);
});
