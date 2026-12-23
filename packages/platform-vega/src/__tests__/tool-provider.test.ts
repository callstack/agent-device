import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  createVegaHostStub,
  createVegaToolProviderStub,
  isAgentDeviceError,
} from '../command-host.fixtures.ts';
import { createVegaToolProvider } from '../tool-provider.ts';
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
    ['on-device', 'VirtualDevice', "vmsgr send 'pkg://com.example.main'"],
    ['on-device', 'VirtualDevice', 'inputd-cli button_press KEY_ENTER --holdDuration 800'],
    ['on-device', 'VirtualDevice', "vlcm terminate-app --pkg-id 'com.example' --force"],
    ['on-device', 'VirtualDevice', '{"method":"getPageSource"}'],
    ['on-device', 'VirtualDevice', "inputd-cli send_text 'AB' --holdShift --interval 40"],
    [
      'on-device',
      'VirtualDevice',
      'for i in $(seq 1 3); do inputd-cli button_press KEY_DELETE --holdDuration 40 & sleep 0.08; done; wait',
    ],
    ['on-device', 'VirtualDevice', 'inputd-cli touch 10 20'],
  ]);

  // `carriesText` keeps a failed text entry from reporting the command, which names the typed text
  assert.deepEqual(
    deviceCommands
      .filter(({ options }) => options?.carriesText === true)
      .map(({ command }) => command),
    ["inputd-cli send_text 'AB' --holdShift --interval 40"],
  );
});

test('open, close and remote presses take the Vega CLI route when no vda shell reaches the device', async () => {
  const noVda = createVegaHostStub({
    respond: (_executable, args) => (args[0] === 'which' ? { exitCode: 1 } : { exitCode: 0 }),
  });
  const unlisted = createVegaHostStub({
    respond: (executable, args) => {
      if (args[0] === 'which') return { stdout: '/sdk/bin/vda\n' };
      if (executable === '/sdk/bin/vda' && args[0] === 'devices') {
        return { stdout: 'List of devices attached\n' };
      }
      return { exitCode: 0 };
    },
  });

  for (const [stub, code, reason] of [
    [noVda, 'TOOL_MISSING', 'vega-vda-not-found'],
    [unlisted, 'COMMAND_FAILED', 'vega-vda-device-not-listed'],
  ] as const) {
    const provider = createVegaToolProvider(stub.toolbox);
    await provider.launchApp('VirtualDevice', 'com.example.main');
    await provider.pressRemote('VirtualDevice', 'KEY_UP');
    await provider.terminateApp('VirtualDevice', 'com.example.main');
    await assert.rejects(
      provider.touch('VirtualDevice', { x: 1, y: 2 }),
      (error: unknown) =>
        isAgentDeviceError(error) &&
        error.code === code &&
        error.details?.reason === reason &&
        error.details?.dispatched === 'no',
    );

    assert.deepEqual(
      stub.commands.filter(({ args }) => args[0] === 'device').map(({ args }) => args.join(' ')),
      [
        'device launch-app --device VirtualDevice --appName com.example.main',
        'device run-cmd --device VirtualDevice --command inputd-cli button_press KEY_UP --holdDuration 40',
        'device terminate-app --device VirtualDevice --appName com.example.main',
      ],
    );
    assert.equal(stub.commands.filter(({ args }) => args.at(-1) === 'shell').length, 0);
  }
});
