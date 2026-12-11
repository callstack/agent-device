import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createVegaToolProviderStub } from '../command-host.fixtures.ts';
import type { VegaDeviceCommandOptions } from '../device-shell.ts';

test('local Vega provider owns CLI argv for each semantic operation', async () => {
  const commands: string[][] = [];
  const deviceCommands: { command: string; options?: VegaDeviceCommandOptions }[] = [];
  const provider = createVegaToolProviderStub({
    isAvailable: async () => true,
    run: async (args) => {
      commands.push([...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    runOnDevice: async (deviceId, command, options) => {
      commands.push(['on-device', deviceId, command]);
      deviceCommands.push({ command, options });
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  await provider.version();
  await provider.listDevices();
  await provider.checkConnected('VirtualDevice');
  await provider.launchApp('VirtualDevice', 'com.example.main');
  await provider.pressRemote('VirtualDevice', 'KEY_ENTER', 800);
  await provider.terminateApp('VirtualDevice', 'com.example.main');
  await provider.callToolkit('VirtualDevice', '{"method":"getPageSource"}');
  await provider.sendText('VirtualDevice', 'AB', { holdShift: true, intervalMs: 40 });
  await provider.pressDelete('VirtualDevice', 3);
  await provider.touch('VirtualDevice', { x: 10, y: 20 });

  assert.deepEqual(commands, [
    ['--version'],
    ['device', 'list'],
    ['device', 'is-connected', '--device', 'VirtualDevice'],
    ['device', 'launch-app', '--device', 'VirtualDevice', '--appName', 'com.example.main'],
    ['on-device', 'VirtualDevice', 'inputd-cli button_press KEY_ENTER --holdDuration 800'],
    ['device', 'terminate-app', '--device', 'VirtualDevice', '--appName', 'com.example.main'],
    [
      'on-device',
      'VirtualDevice',
      `curl -s -m 20 -X POST http://127.0.0.1:8383 -d '{"method":"getPageSource"}'`,
    ],
    ['on-device', 'VirtualDevice', "inputd-cli send_text 'AB' --holdShift --interval 40"],
    [
      'on-device',
      'VirtualDevice',
      'for i in $(seq 1 3); do inputd-cli button_press KEY_DELETE; done',
    ],
    ['on-device', 'VirtualDevice', 'inputd-cli touch 10 20'],
  ]);

  // why: carriesText is what keeps typed text off the `vega device run-cmd` fallback, whose
  // --command argument other processes on the host can read
  assert.deepEqual(
    deviceCommands
      .filter(({ options }) => options?.carriesText === true)
      .map(({ command }) => command),
    ["inputd-cli send_text 'AB' --holdShift --interval 40"],
  );
});
