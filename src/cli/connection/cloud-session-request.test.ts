import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { pluginHome, pluginSource, selectPlugin } from '@agent-device/test-kit';
import type { CliFlags } from '@agent-device/contracts/command';
import { checkHostedHarmony } from '../../platform-runtime/hosted-harmony.ts';
import { readCloudSessionRequest } from './cloud-session-api.ts';
import { prepareCloudSessionRequest } from './cloud-session-request.ts';
import { startConnectTimings } from './connect-timings.ts';
import { hostedVendorSource } from './device-router-plugins.fixtures.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn() };
});
afterEach(() => vi.mocked(runCmd).mockReset());

const HARMONY = '@agent-device/harmonyos';
const ROUTER = '@agent-device/router';
const INSTALL_HARMONY = `agent-device plugins add ${HARMONY}@nightly-0.22`;
const claims = { apiVersion: 3, platform: 'harmonyos' };

function prepare(home: ReturnType<typeof pluginHome>, flags: Partial<CliFlags> = {}) {
  return prepareCloudSessionRequest(
    { help: false, json: false, version: false, platform: 'harmonyos', force: true, ...flags },
    { cwd: home.home, env: home.env },
    startConnectTimings(),
  );
}

function harmonySource(extra: string) {
  return `export default () => ({
    apiVersion: 3,
    contributes: [{kind: "platform", family: "harmonyos", setup: () => ({
      family: "harmonyos",
      inventoryModule: {family: "harmonyos", loadInventory: async () => ({})},
      runtimeModule: {family: "harmonyos", loadRuntime: async () => ({})},
      createInteractor: async () => ({}),
      operations: {toolchainCheck: async () => ({status: "pass"})},
      ${extra}
    })}],
  });`;
}

function selectProvider(home: string, name: string, provider: string, platforms?: string[]) {
  const declared = platforms
    ? hostedVendorSource.replace('{', `{ platforms: ${JSON.stringify(platforms)},`)
    : hostedVendorSource;
  selectPlugin(home, name, pluginSource(provider, { extra: declared }), {
    claims: { apiVersion: 3, provider },
  });
}

test('an OpenHarmony booking installs the missing HarmonyOS plugin and offers the plugins that attach it', async () => {
  const setup = pluginHome();
  selectProvider(setup.home, 'harmony-vendor', 'vendor-a', ['android', 'harmonyos']);
  selectProvider(setup.home, 'older-vendor', 'vendor-b');
  vi.mocked(runCmd).mockImplementation(async (_command, _argv, options) => {
    const directory = path.join(options!.cwd!, 'node_modules', HARMONY);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name: HARMONY,
        version: '0.22.1',
        type: 'module',
        'agent-device': claims,
        exports: { './agent-device': { import: './plugin.mjs' } },
      }),
    );
    fs.writeFileSync(
      path.join(directory, 'plugin.mjs'),
      harmonySource('bindProvider: async () => ({}),'),
    );
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const request = await prepare(setup);
  expect(runCmd).toHaveBeenCalledOnce();
  expect(request.accepts).toEqual([
    'agent-device-daemon',
    { kind: 'plugin', plugin: 'harmony-vendor' },
  ]);
  const ios = await prepare(setup, { platform: 'ios' });
  expect(ios.accepts).toEqual(['agent-device-daemon', { kind: 'plugin', plugin: 'older-vendor' }]);
});

test('a failed HarmonyOS plugin install refuses the booking with the exact command', async () => {
  const setup = pluginHome();
  selectProvider(setup.home, 'harmony-vendor', 'vendor-a', ['harmonyos']);
  vi.mocked(runCmd).mockRejectedValue(new Error('npm failed'));
  await expect(prepare(setup)).rejects.toMatchObject({
    details: {
      reason: 'plugin-not-installed',
      package: HARMONY,
      installCommand: INSTALL_HARMONY,
    },
  });
});

test('the HarmonyOS check loads only the managed package, not another claim of the family', async () => {
  const { home, env } = pluginHome();
  const marker = path.join(home, 'loaded');
  const source = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, "loaded");`;
  selectPlugin(home, 'other-platform', source, { claims });
  await expect(checkHostedHarmony({ cwd: home, env })).rejects.toMatchObject({
    details: { reason: 'plugin-not-installed', package: HARMONY },
  });
  expect(fs.existsSync(marker)).toBe(false);
});

test('refuses an OpenHarmony booking when no provider plugin is loaded', async () => {
  await expect(prepare(pluginHome())).rejects.toMatchObject({
    message: 'No loaded provider plugin can attach a harmonyos device.',
    details: { reason: 'cloud_plugin_required', packages: [ROUTER] },
  });
});

test('refuses a platform with no hosted binding before preparing a replacement', async () => {
  const setup = pluginHome();
  selectProvider(setup.home, 'harmony-vendor', 'vendor-a', ['harmonyos']);
  selectPlugin(setup.home, HARMONY, harmonySource(''), { claims });
  await expect(prepare(setup)).rejects.toMatchObject({
    message: 'Update the HarmonyOS plugin before booking a hosted phone.',
    details: { installCommand: INSTALL_HARMONY },
  });
  expect(runCmd).not.toHaveBeenCalled();
});

test.each([
  [
    'the chosen vendor',
    { vendor: 'vendor-b' },
    {
      packages: ['older-vendor'],
      hint: expect.stringMatching(/agent-device plugins add older-vendor$/),
    },
  ],
  ['every vendor', {}, { packages: ['another-vendor', 'older-vendor', ROUTER] }],
  [
    'a vendor that is not loaded',
    { vendor: 'adc' },
    {
      packages: [ROUTER],
      hint: expect.stringMatching(/agent-device plugins add @agent-device\/router@nightly-0\.22$/),
    },
  ],
])(
  'refuses an OpenHarmony booking when the plugin of %s cannot attach the phone',
  async (_name, flags, details) => {
    const setup = pluginHome();
    selectProvider(setup.home, 'older-vendor', 'vendor-b');
    selectProvider(setup.home, 'another-vendor', 'vendor-c');
    if ('vendor' in flags) selectProvider(setup.home, 'harmony-vendor', 'vendor-a', ['harmonyos']);
    await expect(prepare(setup, flags)).rejects.toMatchObject({
      details: { reason: 'cloud_plugin_required', platform: 'harmonyos', ...details },
    });
    // Nothing else is installed for a booking that cannot attach.
    expect(runCmd).not.toHaveBeenCalled();
  },
);

test.each([
  ['openharmony-phone', '7.0', 'OpenHarmony 7.0'],
  ['harmonyos-next-phone', '6.0', 'HarmonyOS 6.0'],
])('requests the ADC %s profile with its own OS version', (device, osVersion, os) => {
  const request = readCloudSessionRequest({
    help: false,
    json: false,
    version: false,
    vendor: 'adc',
    platform: 'harmonyos',
    device,
    osVersion,
    needs: 'device-eu',
  });
  expect(request).toMatchObject({
    platform: 'harmonyos',
    device,
    vendor: 'adc',
    os,
    needs: ['device-eu'],
  });
});
