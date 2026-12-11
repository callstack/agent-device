import assert from 'node:assert/strict';
import { test } from 'vitest';
import type {
  VegaCommandOptions as ExecOptions,
  VegaCommandResult as ExecResult,
} from '../command-host.ts';
import { AppError } from '@agent-device/kernel/errors';
import { pressVegaTvRemote } from '../input-actions.ts';
import { withVegaToolProvider } from '../tool-provider.ts';
import { createVegaToolProviderStub } from '../command-host.fixtures.ts';

type DeviceCall = { deviceId: string; command: string; timeoutMs?: number };

function deviceShellProvider(answer: ExecResult = { exitCode: 0, stdout: '', stderr: '' }) {
  const calls: DeviceCall[] = [];
  const provider = createVegaToolProviderStub({
    isAvailable: async () => true,
    run: async () => {
      throw new Error('a remote press runs on the device shell, not the Vega CLI');
    },
    runOnDevice: async (deviceId: string, command: string, options?: ExecOptions) => {
      calls.push({ deviceId, command, timeoutMs: options?.timeoutMs });
      return answer;
    },
  });
  return { provider, calls };
}

test('pressVegaTvRemote maps every shared button without leaking key names to callers', async () => {
  const { provider, calls } = deviceShellProvider();

  await withVegaToolProvider(provider, async () => {
    for (const button of [
      'up',
      'down',
      'left',
      'right',
      'select',
      'menu',
      'home',
      'back',
    ] as const) {
      await pressVegaTvRemote({ id: 'VirtualDevice' }, button);
    }
  });

  assert.deepEqual(
    calls.map(({ command }) => command),
    [
      'inputd-cli button_press KEY_UP --holdDuration 40',
      'inputd-cli button_press KEY_DOWN --holdDuration 40',
      'inputd-cli button_press KEY_LEFT --holdDuration 40',
      'inputd-cli button_press KEY_RIGHT --holdDuration 40',
      'inputd-cli button_press KEY_ENTER --holdDuration 350',
      'inputd-cli button_press KEY_MENU --holdDuration 40',
      'inputd-cli button_press KEY_HOMEPAGE --holdDuration 40',
      'inputd-cli button_press KEY_BACK --holdDuration 40',
    ],
  );
});

test('pressVegaTvRemote passes exact hold duration boundaries to inputd', async () => {
  const { provider, calls } = deviceShellProvider();

  await withVegaToolProvider(provider, async () => {
    await pressVegaTvRemote({ id: '192.168.0.10:5555' }, 'select', 0);
    await pressVegaTvRemote({ id: '192.168.0.10:5555' }, 'select', 10_000);
  });

  assert.deepEqual(calls, [
    {
      deviceId: '192.168.0.10:5555',
      command: 'inputd-cli button_press KEY_ENTER --holdDuration 0',
      timeoutMs: 10_000,
    },
    {
      deviceId: '192.168.0.10:5555',
      command: 'inputd-cli button_press KEY_ENTER --holdDuration 10000',
      timeoutMs: 20_000,
    },
  ]);
});

test('pressVegaTvRemote surfaces unsupported inputd controls as command failures', async () => {
  const { provider } = deviceShellProvider({ exitCode: 2, stdout: '', stderr: 'Unsupported key' });

  await assert.rejects(
    withVegaToolProvider(provider, async () => {
      await pressVegaTvRemote({ id: 'VirtualDevice' }, 'menu');
    }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'COMMAND_FAILED' &&
      error.details?.button === 'menu' &&
      error.details?.processExitError === true,
  );
});
