import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { AppError } from '@agent-device/kernel/errors';
import { IOS_DEVICE, IOS_SIMULATOR } from '@agent-device/test-kit';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { TouchReceiverVerdict } from '@agent-device/contracts/backend';
import type { ReadTouchReceiverInput } from '@agent-device/contracts/selector-observation-runtime';
import type { SessionState } from '../../core/session-state.ts';
import { probeIosTouchReceiver } from '../touch-receiver-probe.ts';

const TARGET = { x: 24, y: 210.33, width: 354, height: 44 };
const INCREMENT = { identifier: 'settle-increment', label: 'Increment', rect: TARGET };

function makeSession(device: DeviceInfo = IOS_SIMULATOR): SessionState {
  return { name: 'default', device, createdAt: Date.now(), actions: [] };
}

type ProbeRead = (input: ReadTouchReceiverInput) => Promise<TouchReceiverVerdict>;

function probe(
  readTouchReceiver: ProbeRead,
  options: { device?: DeviceInfo; signal?: AbortSignal } = {},
) {
  return probeIosTouchReceiver({
    session: { ...makeSession(options.device), appBundleId: 'com.example.demo' },
    target: { node: INCREMENT, point: { x: 201, y: 232 } },
    readTouchReceiver,
    execution: { requestId: 'req-1' },
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

test('probeIosTouchReceiver: forwards the target, app scope, and signal to readTouchReceiver', async () => {
  const signal = new AbortController().signal;
  const readTouchReceiver = vi.fn<ProbeRead>(async () => ({ kind: 'target' }));

  assert.deepEqual(await probe(readTouchReceiver, { signal }), { kind: 'target' });
  assert.deepEqual(readTouchReceiver.mock.calls[0]?.[0], {
    target: { node: INCREMENT, point: { x: 201, y: 232 } },
    signal,
    options: { appBundleId: 'com.example.demo' },
    execution: { requestId: 'req-1' },
  });
});

test('probeIosTouchReceiver: a physical device reads every press', async () => {
  const receiver = { identifier: 'row', rect: { x: 0, y: 0, width: 402, height: 874 } };
  const readTouchReceiver = vi.fn<ProbeRead>(async () => ({ kind: 'other', receiver }));

  assert.deepEqual(await probe(readTouchReceiver, { device: IOS_DEVICE }), {
    kind: 'other',
    receiver,
  });
  assert.equal(readTouchReceiver.mock.calls.length, 1);
});

test('probeIosTouchReceiver: a failed read is unknown', async () => {
  const verdict = await probe(async () => {
    throw new AppError('COMMAND_FAILED', 'runner unavailable');
  });

  assert.deepEqual(verdict, { kind: 'unknown' });
});
