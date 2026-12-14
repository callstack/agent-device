import { expect, test, vi } from 'vitest';
import type { HostedPluginAttachment } from '@agent-device/contracts/hosted-attachment';
import type { PlatformHost } from '@agent-device/plugins/contract';
import type { PluginCandidate } from '@agent-device/plugins/registry';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import limrun from '@agent-device/limrun';
import { createDaemonProviderRuntimeComposition } from './provider-device-runtimes.ts';

const store = vi.hoisted(() => vi.fn<() => Promise<PluginCandidate[]>>());

vi.mock('@agent-device/plugins/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/plugins/store')>()),
  storePluginCandidates: store,
}));

const attachment: HostedPluginAttachment = {
  plugin: '@agent-device/limrun',
  input: {
    sessionId: 'fixture-session',
    platform: 'ios',
    expiresAt: '2999-01-01T00:00:00.000Z',
    token: 'fixture-instance-token',
    data: { apiUrl: 'https://instance.example' },
  },
};

test('a hosted attachment daemon refuses an older plugin before setup', async () => {
  const plugin = limrun();
  const provider = plugin.contributes[0];
  const { hostedAttachment: _current, ...older } = provider;
  const setup = vi.fn();
  const unrelatedLoad = vi.fn();
  store.mockResolvedValueOnce([
    {
      source: 'store',
      package: '@agent-device/limrun',
      load: () => ({ ...plugin, contributes: [{ ...older, setup }] }),
    },
    { source: 'store', package: 'unrelated-fixture', load: unrelatedLoad },
  ]);
  await expect(
    createDaemonProviderRuntimeComposition(
      createTestHostEnvironment(),
      {} as PlatformHost,
      attachment,
    ),
  ).rejects.toMatchObject({ details: { reason: 'cloud_plugin_required' } });
  expect(setup).not.toHaveBeenCalled();
  expect(unrelatedLoad).not.toHaveBeenCalled();
});

test('a hosted attachment daemon reports a missing Limrun plugin', async () => {
  store.mockResolvedValueOnce([]);
  await expect(
    createDaemonProviderRuntimeComposition(
      createTestHostEnvironment(),
      {} as PlatformHost,
      attachment,
    ),
  ).rejects.toMatchObject({
    details: { reason: 'cloud_plugin_required', package: '@agent-device/limrun' },
  });
});
