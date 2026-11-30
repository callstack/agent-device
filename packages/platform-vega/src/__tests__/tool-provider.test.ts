import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createLocalVegaToolProvider } from '../tool-provider.ts';

test('local Vega provider owns CLI argv for each semantic operation', async () => {
  const commands: string[][] = [];
  const provider = createLocalVegaToolProvider({
    isAvailable: async () => true,
    run: async (args) => {
      commands.push(args);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    runOnDevice: async (deviceId, command) => {
      commands.push(['on-device', deviceId, command]);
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
    ['on-device', 'VirtualDevice', 'inputd-cli touch 10 20'],
  ]);
});
