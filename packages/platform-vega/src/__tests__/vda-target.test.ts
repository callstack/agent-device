import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import type { VegaCommandResult as ExecResult, VegaCommandRunner } from '../command-host.ts';
import { createVdaTargetResolver, type VdaLookupHost } from '../vda-target.ts';
import { isAgentDeviceError, isCanceledRequest } from '../command-host.fixtures.ts';

const VDA = '/sdk/bin/vda';
const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: '' });

const ADB_DEVICES = ok(
  'List of devices attached\nemulator-5554\tdevice\nemulator-5558\tdevice\nemulator-5556\tdevice\n192.168.0.10:5555\tdevice\n',
);
const VDA_HOSTNAMES: Record<string, string> = {
  'emulator-5554': 'localhost',
  'emulator-5558': 'localhost',
  'emulator-5556': 'amazon-0123456789abcdef',
  '192.168.0.10:5555': 'amazon-tv',
};

const mockRunVda = vi.fn<VdaLookupHost['runVda']>();

function lookupHost(run: VegaCommandRunner['run']): VdaLookupHost {
  return {
    commands: { resolveExecutable: async () => 'vega', run },
    runVda: mockRunVda,
    openVda: async () => {
      throw new Error('a lookup opens no device shell');
    },
  };
}

beforeEach(() => {
  mockRunVda.mockReset();
  mockRunVda.mockImplementation(async (executable, args) => {
    assert.equal(executable, VDA);
    if (args[0] === 'devices') return ADB_DEVICES;
    return ok(`${VDA_HOSTNAMES[args[1]!]}\n`);
  });
});

/** A Vega CLI whose `device info` reports `hostname`, and whose `which vda` finds `vda` unless it is null. */
function vegaCli(
  hostname: string | undefined = 'amazon-0123456789abcdef',
  vda: string | null = VDA,
) {
  const calls: (readonly string[])[] = [];
  const run: VegaCommandRunner['run'] = async (args: readonly string[]) => {
    calls.push(args);
    if (args[0] === 'which') return vda ? ok(`${vda}\n`) : { exitCode: 1, stdout: '', stderr: '' };
    return ok(
      `SDK Version obtained: 2.0\n${JSON.stringify({ deviceName: 'VirtualDevice', hostname })}\n`,
    );
  };
  return { run, calls };
}

const refusedWith =
  (code: string, reason: string) =>
  (error: unknown): boolean =>
    isAgentDeviceError(error) &&
    error.code === code &&
    error.details?.reason === reason &&
    error.details?.deviceId === 'VirtualDevice' &&
    error.details?.dispatched === 'no';

test('the Virtual Device opens on the emulator whose hostname it reports, not the Android one', async () => {
  const { run } = vegaCli();
  const targets = createVdaTargetResolver(lookupHost(run));

  assert.deepEqual(await targets.resolve('VirtualDevice'), { vda: VDA, serial: 'emulator-5556' });
});

test('a serial vda lists is used as is, without a hostname lookup', async () => {
  const { run, calls } = vegaCli();
  const targets = createVdaTargetResolver(lookupHost(run));

  assert.deepEqual(await targets.resolve('192.168.0.10:5555'), {
    vda: VDA,
    serial: '192.168.0.10:5555',
  });
  assert.deepEqual(calls, [['which', 'vda']]);
});

test.each([
  [
    'a device no vda serial answers for',
    () => undefined,
    'some-other-device',
    'vega-vda-no-matching-hostname',
  ],
  [
    'a hostname two vda serials answer for',
    () => undefined,
    'localhost',
    'vega-vda-no-matching-hostname',
  ],
  [
    'a vda that lists no device',
    () => mockRunVda.mockResolvedValue(ok('List of devices attached\n')),
    undefined,
    'vega-vda-device-not-listed',
  ],
  [
    'a device the Vega CLI reports no hostname for',
    () => undefined,
    '',
    'vega-vda-hostname-unreadable',
  ],
])(
  '%s refuses before any device command, with its reason',
  async (_name, arrange, hostname, reason) => {
    const { run } = vegaCli(hostname);
    arrange();

    await assert.rejects(
      createVdaTargetResolver(lookupHost(run)).resolve('VirtualDevice'),
      refusedWith('COMMAND_FAILED', reason),
    );
  },
);

test('a host without vda refuses as a missing tool, without asking vda anything', async () => {
  const { run } = vegaCli(undefined, null);

  await assert.rejects(
    createVdaTargetResolver(lookupHost(run)).resolve('VirtualDevice'),
    refusedWith('TOOL_MISSING', 'vega-vda-not-found'),
  );
  assert.equal(mockRunVda.mock.calls.length, 0);
});

test('a lookup that could not be answered reports its own failure, not a missing vda', async () => {
  const { run } = vegaCli();
  const targets = createVdaTargetResolver(
    lookupHost(async (args: readonly string[]) => {
      if (args[0] === 'which') throw new Error('vega CLI timed out');
      return await run(args);
    }),
  );

  await assert.rejects(targets.resolve('VirtualDevice'), /vega CLI timed out/);
});

test('a vda listing that failed is reported as that failure', async () => {
  mockRunVda.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'adb: no devices' });
  const { run } = vegaCli();

  await assert.rejects(
    createVdaTargetResolver(lookupHost(run)).resolve('VirtualDevice'),
    /Failed to list devices over vda/,
  );
});

test('a refused lookup is not kept: the next command asks again', async () => {
  const missing = vegaCli(undefined, null);
  const targets = createVdaTargetResolver(lookupHost(missing.run));

  await assert.rejects(
    targets.resolve('VirtualDevice'),
    refusedWith('TOOL_MISSING', 'vega-vda-not-found'),
  );
  await assert.rejects(
    targets.resolve('VirtualDevice'),
    refusedWith('TOOL_MISSING', 'vega-vda-not-found'),
  );
  assert.equal(missing.calls.length, 2);
});

test('an answer is kept until it is forgotten', async () => {
  const { run, calls } = vegaCli();
  const targets = createVdaTargetResolver(lookupHost(run));

  await targets.resolve('VirtualDevice');
  await targets.resolve('VirtualDevice');
  const hostnameReads = () => calls.filter((args) => args[0] === 'device').length;
  assert.equal(hostnameReads(), 1);

  targets.forget('VirtualDevice');
  await targets.resolve('VirtualDevice');
  assert.equal(hostnameReads(), 2);
});

test('a caller whose signal aborts is canceled while the shared lookup still answers another caller', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { run } = vegaCli();
  const targets = createVdaTargetResolver(
    lookupHost(async (args: readonly string[]) => {
      await gate;
      return await run(args);
    }),
  );
  const controller = new AbortController();

  const canceled = targets.resolve('VirtualDevice', controller.signal);
  const other = targets.resolve('VirtualDevice');
  controller.abort();
  release();

  await assert.rejects(canceled, isCanceledRequest);
  assert.deepEqual(await other, { vda: VDA, serial: 'emulator-5556' });
  await assert.rejects(targets.resolve('VirtualDevice', AbortSignal.abort()), isCanceledRequest);
});
