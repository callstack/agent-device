import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import type {
  DeviceInventoryHostFor,
  PlatformRequestScope,
} from '@agent-device/contracts/platform-runtime-host';
import { createVegaInventory } from './inventory.ts';

const scope: PlatformRequestScope = {
  signal: new AbortController().signal,
  diagnostics: { emit: () => undefined },
  progress: { report: () => undefined },
};

test('Vega inventory resolves the default CLI lazily and lists the virtual device and hardware', async () => {
  const host = createHost({
    which: async () => undefined,
    isExecutable: async (path) => path === '/Users/test/vega/bin/vega',
    run: async (request) => {
      assert.equal(request.executable, '/Users/test/vega/bin/vega');
      assert.deepEqual(request.args, ['device', 'list']);
      assert.equal(request.timeoutMs, 10_000);
      return result(
        'Found the following devices:\n192.168.0.10:5555 : SERIAL0000000001\nVirtualDevice : tv - aarch64 - VegaOS\n',
      );
    },
  });

  const devices = await createVegaInventory(host).discover({}, scope);

  // Spelled out rather than compared against `parseVegaDeviceList(...)`: using the parser as the
  // expected value lets both sides move together, which is exactly how a dropped row, a serial cut
  // at its port, or a wrong `kind`/`booted` mapping would stay invisible.
  assert.deepEqual(devices, [
    {
      platform: 'vega',
      id: '192.168.0.10:5555',
      name: 'Vega TV (SERIAL0000000001)',
      kind: 'device',
      target: 'tv',
      booted: true,
    },
    {
      platform: 'vega',
      id: 'VirtualDevice',
      name: 'Vega Virtual Device (VirtualDevice)',
      kind: 'emulator',
      target: 'tv',
      booted: true,
    },
  ]);
});

test('Vega inventory reports no devices when the CLI lists none', async () => {
  const host = createHost({ run: async () => result('No devices found\n') });

  assert.deepEqual(await createVegaInventory(host).discover({}, scope), []);
});

test('Vega inventory surfaces a failing device list', async () => {
  const host = createHost({ run: async () => result('', 'vda not running', 1) });

  await assert.rejects(
    createVegaInventory(host).discover({}, scope),
    (error: unknown) => error instanceof AppError && error.code === 'COMMAND_FAILED',
  );
});

function createHost(options: {
  which?: DeviceInventoryHostFor<'vega'>['commands']['which'];
  isExecutable?: DeviceInventoryHostFor<'vega'>['files']['isExecutable'];
  run: DeviceInventoryHostFor<'vega'>['commands']['run'];
}): DeviceInventoryHostFor<'vega'> {
  return {
    commands: { which: options.which ?? (async () => 'vega'), run: options.run },
    files: {
      isExecutable: options.isExecutable ?? (async () => false),
      createTemporaryTextFile: async () => {
        throw new Error('unused');
      },
    },
    homeDirectory: '/Users/test',
  };
}

function result(stdout: string, stderr = '', exitCode = 0) {
  return { stdout, stderr, exitCode };
}
