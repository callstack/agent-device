import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { isRequestCanceledError } from '@agent-device/kernel/errors';
import type { ExecResult } from '@agent-device/host-kit/command';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn() };
});

vi.mock('@agent-device/host-kit/diagnostics', () => ({ emitDiagnostic: vi.fn() }));

import { runCmd } from '@agent-device/host-kit/command';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { createVdaTargetResolver } from '../vda-target.ts';
import type { VegaCliAdapter } from '../tool-provider.ts';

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

const mockRunCmd = vi.mocked(runCmd);
const mockEmit = vi.mocked(emitDiagnostic);

function fallbacks() {
  return mockEmit.mock.calls.map(([event]) => event.data);
}

beforeEach(() => {
  mockRunCmd.mockReset();
  mockEmit.mockReset();
  mockRunCmd.mockImplementation(async (executable, args) => {
    assert.equal(executable, VDA);
    if (args[0] === 'devices') return ADB_DEVICES;
    return ok(`${VDA_HOSTNAMES[args[1]!]}\n`);
  });
});

function vegaCli(hostname = 'amazon-0123456789abcdef', vda: string | null = VDA) {
  const calls: string[][] = [];
  const run: VegaCliAdapter['run'] = async (args) => {
    calls.push(args);
    if (args[0] === 'which') return vda ? ok(`${vda}\n`) : { exitCode: 1, stdout: '', stderr: '' };
    return ok(`${hostname}\n`);
  };
  return { run, calls };
}

test('the Virtual Device opens on the emulator whose hostname it reports, not the Android one', async () => {
  const { run } = vegaCli();
  const targets = createVdaTargetResolver(run, undefined);

  assert.deepEqual(await targets.resolve('VirtualDevice'), { vda: VDA, serial: 'emulator-5556' });
});

test('a serial vda lists is used as is, without a hostname lookup', async () => {
  const { run, calls } = vegaCli();
  const targets = createVdaTargetResolver(run, undefined);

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
    { reason: 'vega-vda-no-matching-hostname' },
  ],
  [
    'a hostname two vda serials answer for',
    () => undefined,
    'localhost',
    { reason: 'vega-vda-no-matching-hostname' },
  ],
  [
    'a vda that lists no device',
    () => mockRunCmd.mockResolvedValue(ok('List of devices attached\n')),
    undefined,
    { reason: 'vega-vda-device-not-listed' },
  ],
  [
    'a failing lookup',
    () => mockRunCmd.mockRejectedValue(new Error('adb server down')),
    undefined,
    { reason: 'vega-vda-lookup-failed', error: 'adb server down' },
  ],
])('%s keeps the Vega CLI route, with its reason', async (_name, arrange, hostname, data) => {
  const { run } = vegaCli(hostname);
  arrange();

  assert.equal(await createVdaTargetResolver(run, undefined).resolve('VirtualDevice'), undefined);
  assert.deepEqual(fallbacks(), [{ deviceId: 'VirtualDevice', ...data }]);
});

test('a fallback is reported once per device, and again after the device is forgotten', async () => {
  const { run } = vegaCli(undefined, null);
  const targets = createVdaTargetResolver(run, undefined);

  await targets.resolve('VirtualDevice');
  await targets.resolve('VirtualDevice');
  assert.equal(mockEmit.mock.calls.length, 1);

  targets.forget('VirtualDevice');
  await targets.resolve('VirtualDevice');
  assert.equal(mockEmit.mock.calls.length, 2);
});

test('a host without vda keeps the Vega CLI route', async () => {
  const { run } = vegaCli(undefined, null);

  assert.equal(await createVdaTargetResolver(run, undefined).resolve('VirtualDevice'), undefined);
  assert.equal(mockRunCmd.mock.calls.length, 0);
  assert.deepEqual(fallbacks(), [{ deviceId: 'VirtualDevice', reason: 'vega-vda-not-found' }]);
});

test('a vda probe that could not be answered is not reported as a host with no vda', async () => {
  const { run } = vegaCli();
  const targets = createVdaTargetResolver(async (args) => {
    if (args[0] === 'which') throw new Error('vega CLI timed out');
    return await run(args);
  }, undefined);

  assert.equal(await targets.resolve('VirtualDevice'), undefined);
  assert.deepEqual(fallbacks(), [
    { deviceId: 'VirtualDevice', reason: 'vega-vda-lookup-failed', error: 'vega CLI timed out' },
  ]);
});

test('a vda listing that failed is not reported as a host that lists no device', async () => {
  mockRunCmd.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'adb: no devices' });
  const { run } = vegaCli();

  assert.equal(await createVdaTargetResolver(run, undefined).resolve('VirtualDevice'), undefined);

  const [fallback] = fallbacks();
  assert.equal(fallback?.deviceId, 'VirtualDevice');
  assert.equal(fallback?.reason, 'vega-vda-lookup-failed');
  assert.match(String(fallback?.error), /Failed to list devices over vda/);
});

test('a device whose own hostname cannot be read names that reason, not an unmatched one', async () => {
  const { run } = vegaCli();
  const targets = createVdaTargetResolver(
    async (args) =>
      args[0] === 'device'
        ? { exitCode: 1, stdout: '', stderr: 'error: device offline' }
        : await run(args),
    undefined,
  );

  assert.equal(await targets.resolve('VirtualDevice'), undefined);
  assert.deepEqual(fallbacks(), [
    { deviceId: 'VirtualDevice', reason: 'vega-vda-hostname-unreadable' },
  ]);
});

test('an answer is kept until it is forgotten', async () => {
  const { run, calls } = vegaCli();
  const targets = createVdaTargetResolver(run, undefined);

  await targets.resolve('VirtualDevice');
  await targets.resolve('VirtualDevice');
  const hostnameReads = () => calls.filter((args) => args[0] === 'device').length;
  assert.equal(hostnameReads(), 1);

  targets.forget('VirtualDevice');
  await targets.resolve('VirtualDevice');
  assert.equal(hostnameReads(), 2);
});

test('a fallback is looked up again after 30 s, a found target is not', async () => {
  vi.useFakeTimers();
  try {
    const missing = vegaCli(undefined, null);
    const missingTargets = createVdaTargetResolver(missing.run, undefined);
    await missingTargets.resolve('VirtualDevice');
    await vi.advanceTimersByTimeAsync(29_999);
    await missingTargets.resolve('VirtualDevice');
    assert.equal(missing.calls.length, 1);
    await vi.advanceTimersByTimeAsync(1);
    await missingTargets.resolve('VirtualDevice');
    assert.equal(missing.calls.length, 2);

    const found = vegaCli();
    const foundTargets = createVdaTargetResolver(found.run, undefined);
    await foundTargets.resolve('VirtualDevice');
    await vi.advanceTimersByTimeAsync(60_000);
    await foundTargets.resolve('VirtualDevice');
    assert.equal(found.calls.filter((args) => args[0] === 'device').length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test('a caller whose signal aborts is canceled while the shared lookup still answers another caller', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { run } = vegaCli();
  const targets = createVdaTargetResolver(async (args) => {
    await gate;
    return await run(args);
  }, undefined);
  const controller = new AbortController();

  const canceled = targets.resolve('VirtualDevice', controller.signal);
  const other = targets.resolve('VirtualDevice');
  controller.abort();
  release();

  await assert.rejects(canceled, isRequestCanceledError);
  assert.deepEqual(await other, { vda: VDA, serial: 'emulator-5556' });
  await assert.rejects(
    targets.resolve('VirtualDevice', AbortSignal.abort()),
    isRequestCanceledError,
  );
});
