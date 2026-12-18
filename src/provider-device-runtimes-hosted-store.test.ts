import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import type { HostedPluginAttachment } from '@agent-device/contracts/hosted-attachment';
import type { PlatformHost } from '@agent-device/plugins/contract';
import type { PluginCandidate } from '@agent-device/plugins/registry';
import { pluginHome, pluginSource, selectPlugin } from '@agent-device/test-kit';
import { createDaemonProviderRuntimeComposition } from './provider-device-runtimes.ts';

const hosting = vi.hoisted(() => ({ candidate: undefined as PluginCandidate | undefined }));

vi.mock('@agent-device/plugins/store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@agent-device/plugins/store')>();
  return {
    ...original,
    storePluginCandidates: async (env: NodeJS.ProcessEnv) => [
      ...(hosting.candidate ? [hosting.candidate] : []),
      ...(await original.storePluginCandidates(env)),
    ],
  };
});

const attachment: HostedPluginAttachment = {
  plugin: 'hosted-fixture',
  input: {
    sessionId: 'fixture-session',
    platform: 'ios',
    expiresAt: '2999-01-01T00:00:00.000Z',
    token: 'fixture-token',
    data: {},
  },
};

function hostedCandidate(): PluginCandidate {
  const bind = async () => ({
    runtime: {
      provider: 'hosted',
      ownsDevice: () => false,
      getInteractor: () => undefined,
      deviceInventoryProvider: async () => [],
      leaseLifecycle: {},
      shutdown: async () => {},
    },
    platformModule: {
      owner: { kind: 'provider-runtime', provider: 'hosted', instance: 'test' },
      loadRuntime: async () => {
        throw new Error('lazy');
      },
    },
  });
  return {
    source: 'store',
    package: 'hosted-fixture',
    load: () => ({
      apiVersion: 3,
      contributes: [
        {
          kind: 'provider',
          provider: 'hosted',
          credentials: { variables: [] },
          hostedAttachment: { inspect: () => ({ target: 'mobile', assignment: 'a' }), bind },
          setup: bind,
        },
      ],
    }),
  } as PluginCandidate;
}

test('a hosted attachment daemon does not call an installed package it never loaded stale', async () => {
  const { home, env } = pluginHome();
  selectPlugin(home, 'second-plugin', pluginSource('second'));
  hosting.candidate = hostedCandidate();
  const composition = await createDaemonProviderRuntimeComposition(
    { env, cwd: process.cwd() },
    {} as PlatformHost,
    attachment,
  );
  try {
    expect(composition.inventory.map(({ package: name }) => name)).toEqual(['hosted-fixture']);
    expect(() => composition.assertSelectionCurrent?.('second-plugin')).not.toThrow();

    const configPath = path.join(home, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    delete config.plugins['second-plugin'];
    fs.writeFileSync(configPath, JSON.stringify(config));
    expect(() => composition.assertSelectionCurrent?.('second-plugin')).toThrowError(
      expect.objectContaining({
        details: expect.objectContaining({ reason: 'daemon-plugin-set-stale' }),
      }),
    );
  } finally {
    await composition.shutdown();
  }
});
