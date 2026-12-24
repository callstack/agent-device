import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { pluginHome, selectPlugin } from '@agent-device/test-kit';
import { prepareCloudSessionRequest } from './cloud-session-request.ts';
import { startConnectTimings } from './connect-timings.ts';

const flags = {
  help: false,
  json: false,
  version: false,
  platform: 'harmonyos',
  force: true,
} as const;
const claims = { apiVersion: 3, platform: 'harmonyos' };

function prepare(home: ReturnType<typeof pluginHome>) {
  const timings = startConnectTimings();
  const host = { cwd: home.home, env: home.env };
  return prepareCloudSessionRequest(flags, host, timings);
}

test('a forced booking requires the managed HarmonyOS plugin without loading other family claims', async () => {
  const setup = pluginHome();
  const marker = path.join(setup.home, 'loaded');
  const source = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, "loaded");`;
  selectPlugin(setup.home, 'other-platform', source, { claims });
  const result = prepare(setup);
  await expect(result).rejects.toMatchObject({
    details: { reason: 'plugin-not-installed', package: '@agent-device/harmonyos' },
  });
  const loaded = fs.existsSync(marker);
  expect(loaded).toBe(false);
});

test('refuses a platform with no hosted binding before preparing a replacement', async () => {
  const setup = pluginHome();
  const source = `export default () => ({
    apiVersion: 3,
    contributes: [{kind: "platform", family: "harmonyos", setup: () => ({
      family: "harmonyos",
      inventoryModule: {family: "harmonyos", loadInventory: async () => ({})},
      runtimeModule: {family: "harmonyos", loadRuntime: async () => ({})},
      createInteractor: async () => ({}),
      operations: {toolchainCheck: async () => ({status: "pass"})},
    })}],
  });`;
  selectPlugin(setup.home, '@agent-device/harmonyos', source, { claims });
  const result = prepare(setup);
  await expect(result).rejects.toMatchObject({
    details: { hint: 'Run agent-device plugins add @agent-device/harmonyos.' },
  });
});
