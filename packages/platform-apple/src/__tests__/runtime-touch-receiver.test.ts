import assert from 'node:assert/strict';
import { beforeEach, expect, test, vi } from 'vitest';
import { IOS_SIMULATOR } from '../__tests__/device-fixtures.ts';

const { readAppleRunnerTouchReceiver } = vi.hoisted(() => ({
  readAppleRunnerTouchReceiver: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
}));

vi.mock('../core/runner-selector-query.ts', () => ({ readAppleRunnerTouchReceiver }));

import {
  bindAppleTouchReceiverRuntime,
  classifyTouchReceiverReading,
  type TouchReceiverReading,
} from '../runtime-touch-receiver.ts';

beforeEach(() => {
  readAppleRunnerTouchReceiver.mockReset();
});

const APP = 'com.example.app';
const TARGET = { x: 24, y: 210.33, width: 354, height: 44 };
const SCREEN = { x: 0, y: 0, width: 402, height: 874 };
const INCREMENT = { identifier: 'settle-increment', label: 'Increment', rect: TARGET };

function measured(...chain: Array<{ identifier?: string; label?: string; rect: typeof TARGET }>) {
  return { kind: 'measured', chain } as const satisfies TouchReceiverReading;
}

test('classifyTouchReceiverReading: the target hit at the point receives the touch', () => {
  const reading = measured(
    { identifier: 'settle-increment', label: 'Increment', rect: TARGET },
    { identifier: 'settle-lab-root', rect: SCREEN },
  );
  assert.deepEqual(classifyTouchReceiverReading(reading, INCREMENT), { kind: 'target' });
});

test('classifyTouchReceiverReading: a child hit inside the target still reaches it', () => {
  const child = { label: 'Increment', rect: { x: 36, y: 222, width: 70, height: 20 } };
  const sameFrameChild = { label: 'Increment', rect: TARGET };
  const reading = measured(child, sameFrameChild, { ...INCREMENT }, { rect: SCREEN });
  assert.deepEqual(classifyTouchReceiverReading(reading, INCREMENT), { kind: 'target' });
});

test('classifyTouchReceiverReading: an overlay over the target is the receiver', () => {
  const overlay = { identifier: 'settle-overlay-panel', rect: SCREEN };
  assert.deepEqual(classifyTouchReceiverReading(measured(overlay), INCREMENT), {
    kind: 'other',
    receiver: overlay,
  });
});

test('classifyTouchReceiverReading: a cover over the target centre only is the receiver', () => {
  const toast = { label: 'Saving', rect: { x: 120, y: 220, width: 160, height: 60 } };
  const reading = measured(toast, { identifier: 'settle-lab-root', rect: SCREEN });
  assert.deepEqual(classifyTouchReceiverReading(reading, INCREMENT), {
    kind: 'other',
    receiver: toast,
  });
});

test('classifyTouchReceiverReading: a target-sized element with another identity is not the target', () => {
  const lookalike = { identifier: 'settle-blocker', label: 'Increment', rect: TARGET };
  assert.equal(classifyTouchReceiverReading(measured(lookalike), INCREMENT).kind, 'other');
  const relabelled = { label: 'Overlay', rect: TARGET };
  assert.equal(classifyTouchReceiverReading(measured(relabelled), INCREMENT).kind, 'other');
});

test('classifyTouchReceiverReading: an element without the target name does not confirm it', () => {
  const unnamedOverlay = { rect: TARGET };
  assert.equal(classifyTouchReceiverReading(measured(unnamedOverlay), INCREMENT).kind, 'other');
  const labelOnly = { label: 'Increment', rect: TARGET };
  assert.equal(classifyTouchReceiverReading(measured(labelOnly), INCREMENT).kind, 'target');
  const elsewhere = { label: 'Increment', rect: { ...TARGET, y: TARGET.y + 60 } };
  assert.equal(classifyTouchReceiverReading(measured(elsewhere), INCREMENT).kind, 'other');
});

test('classifyTouchReceiverReading: a live frame within the capture band still names the target', () => {
  const drifted = { ...INCREMENT, rect: { ...TARGET, y: TARGET.y + 0.8, height: 43.2 } };
  assert.equal(classifyTouchReceiverReading(measured(drifted), INCREMENT).kind, 'target');
});

test('classifyTouchReceiverReading: a partly scrolled-out target is its whole live frame', () => {
  // The smoke `automation-press` button: the snapshot clips its rect to the scroll view, and the
  // hit test answers the whole button, larger than the clipped rect, so the walk stops there.
  const clipped = {
    identifier: 'automation-press',
    label: 'Press canary',
    rect: { x: 34.33333396911621, y: 815.9999809265137, width: 333.33331298828125, height: 24 },
  };
  const live = {
    label: 'Press canary',
    rect: { x: 34.33333396911621, y: 815.9999809265137, width: 333.33331298828125, height: 44.67 },
  };
  assert.deepEqual(classifyTouchReceiverReading(measured(live), clipped), { kind: 'target' });
  const unnamedCover = { rect: live.rect };
  assert.equal(classifyTouchReceiverReading(measured(unnamedCover), clipped).kind, 'other');
});

test('classifyTouchReceiverReading: an unnamed target is an unnamed element at its position', () => {
  const icon = { rect: TARGET };
  assert.equal(classifyTouchReceiverReading(measured({ rect: TARGET }), icon).kind, 'target');
  const named = { label: 'Overlay', rect: TARGET };
  assert.equal(classifyTouchReceiverReading(measured(named), icon).kind, 'other');
});

test('classifyTouchReceiverReading: an unnamed target that only nests with an unnamed element is unknown', () => {
  const clippedIcon = { rect: { ...TARGET, height: 24 } };
  assert.deepEqual(classifyTouchReceiverReading(measured({ rect: TARGET }), clippedIcon), {
    kind: 'unknown',
  });
  assert.equal(
    classifyTouchReceiverReading(measured({ rect: SCREEN }), clippedIcon).kind,
    'unknown',
  );
});

test('classifyTouchReceiverReading: a control with another identifier ends the walk', () => {
  // The hit control has its own identifier and the target's label; the target has no identifier.
  const unidentified = { label: 'Increment', rect: TARGET };
  const blocker = { identifier: 'settle-blocker', label: 'Increment', rect: TARGET };
  assert.equal(classifyTouchReceiverReading(measured(blocker), unidentified).kind, 'other');
  // A smaller control is hit, and only an ancestor above it carries the target's label.
  const button = { identifier: 'settle-blocker', rect: { x: 150, y: 220, width: 100, height: 24 } };
  const container = { label: 'Increment', rect: TARGET };
  assert.deepEqual(classifyTouchReceiverReading(measured(button, container), unidentified), {
    kind: 'other',
    receiver: button,
  });
  assert.equal(
    classifyTouchReceiverReading(measured(button, { ...INCREMENT }), INCREMENT).kind,
    'other',
  );
});

test('classifyTouchReceiverReading: a windowed app is inapplicable, a failed read unknown', () => {
  assert.deepEqual(classifyTouchReceiverReading({ kind: 'windowed' }, INCREMENT), {
    kind: 'inapplicable',
  });
  assert.deepEqual(classifyTouchReceiverReading({ kind: 'failed' }, INCREMENT), {
    kind: 'unknown',
  });
  assert.deepEqual(classifyTouchReceiverReading(measured(), INCREMENT), { kind: 'unknown' });
});

const TARGET_RECT = { x: 24, y: 210, width: 354, height: 44 };
const TARGET_NODE = { identifier: 'increment', label: 'Increment', rect: TARGET_RECT };

function bind(signal?: AbortSignal) {
  return bindAppleTouchReceiverRuntime({
    device: IOS_SIMULATOR,
    signal: signal ?? new AbortController().signal,
  });
}

function readTouchReceiver(data: Record<string, unknown>, node = TARGET_NODE) {
  readAppleRunnerTouchReceiver.mockResolvedValue(data);
  return bind().readTouchReceiver({
    target: { node, point: { x: 201, y: 232 } },
    appBundleId: APP,
  });
}

test('the touch receiver read forwards the point, target and runner execution, and classifies the chain', async () => {
  readAppleRunnerTouchReceiver.mockResolvedValue({
    receiverRead: 'measured',
    receiverChain: [{ identifier: 'increment', label: 'Increment', rect: TARGET_RECT }],
  });

  const verdict = await bind().readTouchReceiver({
    target: { node: TARGET_NODE, point: { x: 201, y: 232 } },
    appBundleId: APP,
    execution: { requestId: 'req-9', logPath: '/tmp/runner.log' },
  });

  expect(readAppleRunnerTouchReceiver).toHaveBeenCalledWith(
    IOS_SIMULATOR,
    { x: 201, y: 232 },
    TARGET_RECT,
    APP,
    expect.objectContaining({ requestId: 'req-9', logPath: '/tmp/runner.log' }),
  );
  expect(verdict).toEqual({ kind: 'target' });
});

test('the touch receiver read projects each element of a measured chain', async () => {
  const overlay = { identifier: 'overlay', rect: { x: 0, y: 0, width: 402, height: 874 } };
  await expect(
    readTouchReceiver({
      receiverRead: 'measured',
      receiverChain: [{ ...overlay, label: 7 }, { rect: TARGET_RECT }],
    }),
  ).resolves.toEqual({ kind: 'other', receiver: overlay });
});

test('the touch receiver read keeps a windowed answer apart from a failed one', async () => {
  await expect(readTouchReceiver({ receiverRead: 'windowed' })).resolves.toEqual({
    kind: 'inapplicable',
  });
  await expect(readTouchReceiver({ receiverRead: 'failed' })).resolves.toEqual({
    kind: 'unknown',
  });
});

test('a measured touch receiver chain with any unreadable element is unknown', async () => {
  for (const receiverChain of [
    [],
    [{ rect: TARGET_RECT, identifier: 'increment' }, { label: 'No frame' }],
    undefined,
  ]) {
    await expect(readTouchReceiver({ receiverRead: 'measured', receiverChain })).resolves.toEqual({
      kind: 'unknown',
    });
  }
});

test('the touch receiver read refuses an aborted signal without asking the runner', async () => {
  const controller = new AbortController();
  controller.abort();

  await expect(
    bind().readTouchReceiver({
      target: { node: TARGET_NODE, point: { x: 201, y: 232 } },
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(readAppleRunnerTouchReceiver).not.toHaveBeenCalled();
});
