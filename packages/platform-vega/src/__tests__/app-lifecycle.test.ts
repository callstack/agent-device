import assert from 'node:assert/strict';
import { test } from 'vitest';
import { closeVegaApp, openVegaApp, openVegaDevice } from '../app-lifecycle.ts';
import { withVegaToolProvider } from '../tool-provider.ts';
import { createVegaToolProviderStub } from '../command-host.fixtures.ts';

test('Vega app lifecycle checks the device with the Vega CLI and starts and stops apps in its shell', async () => {
  const commands: string[][] = [];
  const provider = createVegaToolProviderStub({
    isAvailable: async () => true,
    run: async (args) => {
      commands.push([...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    runOnDevice: async (deviceId, command) => {
      commands.push(['on-device', deviceId, command]);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  await withVegaToolProvider(provider, async () => {
    await openVegaDevice({ id: 'amazon-vvd' });
    await openVegaApp({ id: 'amazon-vvd' }, 'com.example.app.main');
    await closeVegaApp({ id: 'amazon-vvd' }, 'com.example.app.main');
  });

  assert.deepEqual(commands, [
    ['device', 'is-connected', '--device', 'amazon-vvd'],
    ['on-device', 'amazon-vvd', "vmsgr send 'pkg://com.example.app.main'"],
    ['on-device', 'amazon-vvd', "vlcm terminate-app --pkg-id 'com.example.app' --force"],
  ]);
});
