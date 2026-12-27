import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { pluginHome, pluginSource, selectPlugin } from '@agent-device/test-kit';
import { hostedPluginAccepts } from './cloud-plugin-attachment.ts';
import { ensureDeviceRouterPlugins } from './device-router-plugins.ts';
import { installRouterPackage, hostedVendorSource } from './device-router-plugins.fixtures.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn() };
});
afterEach(() => vi.mocked(runCmd).mockReset());

const INSTALLING =
  'Installing DeviceRouter vendor plugins (@agent-device/router@nightly-0.22)...\n';
const VENDORS = [
  '@agent-device/adc',
  '@agent-device/limrun',
  '@agent-device/revyl',
  '@run-cloud/agent-device',
];
const PROVIDERS = ['adc', 'limrun', 'revyl', 'runcloud'];

async function ensure(env: NodeJS.ProcessEnv): Promise<string[]> {
  const output: string[] = [];
  await ensureDeviceRouterPlugins(env, (text) => output.push(text));
  return output;
}

function selections(home: string): Record<string, { installation: string }> {
  return JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).plugins;
}

test('an empty store gets the router, and the offered plugins include its vendors', async () => {
  const { env } = pluginHome();
  // A prime before the install, as an earlier step of the same process would leave it.
  expect(await hostedPluginAccepts(env, { platform: 'ios' })).toEqual([]);
  vi.mocked(runCmd).mockImplementation(installRouterPackage);
  expect(await ensure(env)).toEqual([INSTALLING]);
  expect((await hostedPluginAccepts(env, { platform: 'ios' })).map(({ plugin }) => plugin)).toEqual(
    VENDORS,
  );
});

test('a missing vendor is added back and the selected ones stay as they are', async () => {
  const { home, env } = pluginHome();
  for (const name of VENDORS.slice(0, 2))
    selectPlugin(
      home,
      name,
      pluginSource(PROVIDERS[VENDORS.indexOf(name)]!, { extra: hostedVendorSource }),
    );
  const before = selections(home);
  vi.mocked(runCmd).mockImplementation(installRouterPackage);
  expect(await ensure(env)).toEqual([INSTALLING]);
  const after = selections(home);
  expect(Object.keys(after).sort()).toEqual(VENDORS);
  for (const name of VENDORS.slice(0, 2)) expect(after[name]).toEqual(before[name]);
});

// store.test.ts covers how an npm error code reaches the failure; this covers the connect's line.
test('a failed install prints its code and the manual command, never the failure text', async () => {
  const { home, env } = pluginHome();
  vi.mocked(runCmd).mockRejectedValue(
    new Error('npm failed: https://user:secret@registry.example/@agent-device/router'),
  );
  expect(await ensure(env)).toEqual([
    INSTALLING,
    'Could not install the DeviceRouter vendor plugins (COMMAND_FAILED). To add them, run agent-device plugins add @agent-device/router@nightly-0.22\n',
  ]);
  expect(fs.existsSync(path.join(home, 'config.json'))).toBe(false);
});

test('every vendor already selected means nothing is installed', async () => {
  const { home, env } = pluginHome();
  for (const name of VENDORS)
    selectPlugin(
      home,
      name,
      pluginSource(PROVIDERS[VENDORS.indexOf(name)]!, { extra: hostedVendorSource }),
    );
  expect(await ensure(env)).toEqual([]);
  expect(runCmd).not.toHaveBeenCalled();
});
