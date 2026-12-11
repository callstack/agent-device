import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';

vi.mock('@agent-device/plugins/plugin-sync', () => ({
  prepareInstalledPlugins: vi.fn(async () => ({ kind: 'current' })),
}));

import { prepareInstalledPlugins } from '@agent-device/plugins/plugin-sync';
import { prepareStandaloneDaemonPlugins } from '../daemon-plugin-sync.ts';

afterEach(() => vi.mocked(prepareInstalledPlugins).mockClear());

test('a standalone daemon prepares its own host plugins', async () => {
  const host = { env: { AGENT_DEVICE_HOME: '/plugins' }, cwd: '/' };
  await prepareStandaloneDaemonPlugins(host);
  assert.equal(vi.mocked(prepareInstalledPlugins).mock.calls[0]?.[0], host);
});

test.each([
  ['a launcher-spawned daemon', { AGENT_DEVICE_DAEMON_PROGRESS_CHANNEL: '1' }],
  ['a hosted-attachment daemon', { AGENT_DEVICE_HOSTED_ATTACHMENT: 'attachment' }],
])('%s uses the committed selections', async (_label, env) => {
  await prepareStandaloneDaemonPlugins({ env, cwd: '/' });
  assert.equal(vi.mocked(prepareInstalledPlugins).mock.calls.length, 0);
});
