import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import type { HostDiagnosticsContext } from '@agent-device/contracts/host-diagnostics';
import type { VegaToolProvider } from '@agent-device/contracts/vega-tool-provider';
import { createVegaHostStub } from '../command-host.fixtures.ts';
import { createVegaToolbox } from '../toolbox.ts';
import { withVegaToolProvider } from '../tool-provider.ts';
import { vegaToolchainCheck } from '../doctor.ts';

// Doctor runs on the plugin's command route; a scoped test provider still wins.
function doctorCommands() {
  return createVegaHostStub().toolbox;
}

function contextWith(local: () => Promise<readonly DeviceInfo[]>): HostDiagnosticsContext {
  return Object.freeze({
    stateDir: '/tmp/state',
    metroPort: 8081,
    shouldProbeMetro: false,
    isProviderDevice: () => false,
    emitProgress: () => {},
    listLocalDeviceInventory: local,
    shouldPropagateInventoryProbeError: shouldPropagateInventoryProbeError,
    transportOverrides: Object.freeze({}),
  });
}

function shouldPropagateInventoryProbeError(error: unknown): boolean {
  if (isRequestCanceledError(error)) return true;
  if (
    error instanceof AppError &&
    error.code === 'COMMAND_FAILED' &&
    error.details?.reason === 'device_inventory_context_unavailable'
  ) {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

test('Vega doctor reports CLI version and connected-device readiness through semantic provider', async () => {
  const check = await withVegaToolProvider(makeVegaProvider(), async () =>
    vegaToolchainCheck(
      contextWith(async () => [VEGA_VVD]),
      doctorCommands(),
    ),
  );

  assert.deepEqual(check, {
    id: 'toolchain',
    status: 'pass',
    summary: 'Vega toolchain: Vega CLI 1.3.2; VVD running.',
    hint: undefined,
    evidence: {
      vegaVersion: 'Vega CLI 1.3.2',
      deviceList: 'VirtualDevice',
    },
  });
});

/**
 * Vega CLI lists a physical TV it cannot validate as an ordinary device, so the VVD gate stays false while the
 * device itself is still named in the evidence.
 */
test('Vega doctor does not report an unvalidated physical TV as supported readiness', async () => {
  const check: DoctorCheck = await withVegaToolProvider(makeVegaProvider(), async () =>
    vegaToolchainCheck(
      contextWith(async () => [
        {
          platform: 'vega',
          id: '192.168.0.178:5555',
          name: 'Vega TV (G071R20720350DT6)',
          kind: 'device',
          target: 'tv',
          booted: true,
        },
      ]),
      doctorCommands(),
    ),
  );

  assert.equal(check.summary, 'Vega toolchain: Vega CLI 1.3.2; no running VVD.');
  assert.equal(check.hint, 'Start the Vega Virtual Device and retry doctor.');
  assert.deepEqual(check.evidence, {
    vegaVersion: 'Vega CLI 1.3.2',
    deviceList: '192.168.0.178:5555',
  });
});

test('Vega doctor names no device when the inventory probe fails', async () => {
  const check: DoctorCheck = await withVegaToolProvider(makeVegaProvider(), async () =>
    vegaToolchainCheck(
      contextWith(async () => {
        throw new AppError('COMMAND_FAILED', 'Failed to list Vega devices');
      }),
      doctorCommands(),
    ),
  );

  assert.deepEqual(check.evidence, { vegaVersion: 'Vega CLI 1.3.2', deviceList: null });
});

test('Vega doctor propagates canonical request cancellation', async () => {
  await assert.rejects(
    withVegaToolProvider(makeVegaProvider(), async () =>
      vegaToolchainCheck(
        contextWith(async () => {
          throw new AppError('COMMAND_FAILED', 'request canceled');
        }),
        doctorCommands(),
      ),
    ),
    (error: unknown) => error instanceof AppError && error.message === 'request canceled',
  );
});

test('Vega doctor propagates missing request inventory context', async () => {
  await assert.rejects(
    withVegaToolProvider(makeVegaProvider(), async () =>
      vegaToolchainCheck(
        contextWith(async () => {
          throw new AppError('COMMAND_FAILED', 'device inventory context unavailable', {
            reason: 'device_inventory_context_unavailable',
          });
        }),
        doctorCommands(),
      ),
    ),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'device_inventory_context_unavailable',
  );
});

test('Vega doctor preserves the missing-tool diagnostic without probing inventory', async () => {
  const provider: VegaToolProvider = {
    ...makeVegaProvider(),
    isAvailable: async () => false,
  };
  const check = await withVegaToolProvider(provider, async () =>
    vegaToolchainCheck(
      contextWith(async () => {
        throw new Error('inventory must not be probed');
      }),
      doctorCommands(),
    ),
  );

  assert.deepEqual(check, {
    id: 'toolchain',
    status: 'info',
    summary: 'Vega toolchain: Vega CLI not found.',
    hint: 'Install Vega Developer Tools or ensure ~/vega/bin/vega is executable.',
    command: 'vega --version',
  });
});

test('Vega doctor keeps version failures diagnostic when neutral inventory fails', async () => {
  const provider: VegaToolProvider = {
    ...makeVegaProvider(),
    version: async () => ({ exitCode: 1, stdout: '', stderr: 'version failed' }),
  };
  const check = await withVegaToolProvider(provider, async () =>
    vegaToolchainCheck(
      contextWith(async () => {
        throw new Error('inventory failed');
      }),
      doctorCommands(),
    ),
  );

  assert.deepEqual(check, {
    id: 'toolchain',
    status: 'info',
    summary: 'Vega toolchain: CLI found but version check failed.',
    hint: 'Start the Vega Virtual Device and retry doctor.',
    evidence: { vegaVersion: null, deviceList: null },
  });
});

const VEGA_VVD: DeviceInfo = {
  platform: 'vega',
  id: 'VirtualDevice',
  name: 'Vega Virtual Device (VirtualDevice)',
  kind: 'emulator',
  target: 'tv',
  booted: true,
};

function makeVegaProvider(): VegaToolProvider {
  return {
    isAvailable: async () => true,
    version: async () => ({ exitCode: 0, stdout: 'Vega CLI 1.3.2\n', stderr: '' }),
    listDevices: unexpected,
    checkConnected: unexpected,
    launchApp: unexpected,
    terminateApp: unexpected,
    pressRemote: unexpected,
    pressDelete: unexpected,
    callToolkit: unexpected,
    sendText: unexpected,
    takesKeysInPlace: () => false,
    noteTakesKeysInPlace: () => undefined,
    touch: unexpected,
  };
}

async function unexpected(): Promise<never> {
  throw new Error('unexpected Vega operation');
}

test('Vega groups probes independently of cancellation and stops before inventory', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const { host } = createVegaHostStub();
  const runCommand = vi.fn(host.runCommand);
  const tools = createVegaToolbox({ ...host, runCommand });
  const inventory = vi.fn(async () => []);
  const context = contextWith(inventory);
  await vegaToolchainCheck(context, tools);
  await tools.commands.run(['device', 'is-connected', '--device', 'tv'], { signal });
  runCommand.mockImplementationOnce(async () => {
    controller.abort();
    return { exitCode: 0, stdout: '', stderr: '' };
  });
  await assert.rejects(
    vegaToolchainCheck({ ...context, signal }, tools),
    (error) => error === signal.reason,
  );
  assert.equal(inventory.mock.calls.length, 1);
  assert.deepEqual(
    runCommand.mock.calls.map(([, , options]) => [options.detached, options.signal]),
    [
      [true, undefined],
      [undefined, signal],
      [true, signal],
    ],
  );
});

test('Vega availability honors cancellation before lookup and before reporting a missing tool', async () => {
  const controller = new AbortController();
  const signal = controller.signal;
  let probes = 0;
  const provider: VegaToolProvider = {
    ...makeVegaProvider(),
    isAvailable: async (probeSignal) => {
      probes++;
      assert.equal(probeSignal, signal);
      controller.abort();
      return false;
    },
  };
  const check = () =>
    withVegaToolProvider(provider, async () =>
      vegaToolchainCheck({ ...contextWith(unexpected), signal }, doctorCommands()),
    );
  await assert.rejects(check(), (error) => error === signal.reason);
  await assert.rejects(check(), (error) => error === signal.reason);
  assert.equal(probes, 1);
});
