import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { AppError } from '@agent-device/kernel/errors';
import { IOS_SIMULATOR } from '@agent-device/test-kit';
import type { TouchRuntimeOperations } from '@agent-device/contracts/touch-runtime';
import type { SessionState } from '../../core/session-state.ts';
import { probeIosTouchReceiver } from '../touch-receiver-probe.ts';

// The verdict classification of the iOS hit test has its own tests in platform-apple.

const TARGET = { x: 24, y: 210.33, width: 354, height: 44 };
const SCREEN = { x: 0, y: 0, width: 402, height: 874 };
const INCREMENT = { identifier: 'settle-increment', label: 'Increment', rect: TARGET };

function makeSession(): SessionState {
  return { name: 'default', device: IOS_SIMULATOR, createdAt: Date.now(), actions: [] };
}

type ReadTouchReceiver = TouchRuntimeOperations['readTouchReceiver'];

function probe(readTouchReceiver: ReadTouchReceiver, options: { signal?: AbortSignal } = {}) {
  return probeIosTouchReceiver({
    session: { ...makeSession(), appBundleId: 'com.example.demo' },
    target: { node: INCREMENT, point: { x: 201, y: 232 } },
    readTouchReceiver,
    execution: { requestId: 'req-1' },
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

test('probeIosTouchReceiver: asks the hit test at the tap point with the app scope and signal', async () => {
  const signal = new AbortController().signal;
  const readTouchReceiver = vi.fn<ReadTouchReceiver>(async () => ({ kind: 'target' }));

  assert.deepEqual(await probe(readTouchReceiver, { signal }), { kind: 'target' });
  assert.deepEqual(readTouchReceiver.mock.calls[0]?.[0], {
    target: { node: INCREMENT, point: { x: 201, y: 232 } },
    signal,
    appBundleId: 'com.example.demo',
    execution: { requestId: 'req-1' },
  });
});

test('probeIosTouchReceiver: returns the owner verdict and reads once per press', async () => {
  const receiver = { identifier: 'row', rect: SCREEN };
  const readTouchReceiver = vi.fn<ReadTouchReceiver>(async () => ({ kind: 'other', receiver }));

  assert.deepEqual(await probe(readTouchReceiver), {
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
