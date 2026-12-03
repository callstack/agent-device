import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { AppError } from '@agent-device/kernel/errors';
import { IOS_DEVICE, IOS_SIMULATOR } from '@agent-device/test-kit';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type {
  QuerySelectorInput,
  QuerySelectorResult,
  TouchReceiverReading,
} from '@agent-device/contracts/selector-observation-runtime';
import type { SessionState } from '../../core/session-state.ts';
import { classifyTouchReceiverReading, probeIosTouchReceiver } from '../touch-receiver-probe.ts';

const TARGET = { x: 24, y: 210.33, width: 354, height: 44 };
const SCREEN = { x: 0, y: 0, width: 402, height: 874 };
const INCREMENT = { identifier: 'settle-increment', label: 'Increment', rect: TARGET };

function measured(...chain: Array<{ identifier?: string; label?: string; rect: typeof TARGET }>) {
  return { kind: 'measured', chain } as const satisfies TouchReceiverReading;
}

function makeSession(device: DeviceInfo = IOS_SIMULATOR): SessionState {
  return { name: 'default', device, createdAt: Date.now(), actions: [] };
}

type ProbeQuery = (input: QuerySelectorInput) => Promise<QuerySelectorResult>;

function probe(
  querySelector: ProbeQuery,
  options: { device?: DeviceInfo; nestedTouchControl?: boolean; signal?: AbortSignal } = {},
) {
  return probeIosTouchReceiver({
    session: { ...makeSession(options.device), appBundleId: 'com.example.demo' },
    target: {
      node: INCREMENT,
      point: { x: 201, y: 232 },
      nestedTouchControl: options.nestedTouchControl ?? false,
    },
    querySelector,
    execution: { requestId: 'req-1' },
    ...(options.signal ? { signal: options.signal } : {}),
  });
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
  assert.deepEqual(classifyTouchReceiverReading(undefined, INCREMENT), { kind: 'unknown' });
  assert.deepEqual(classifyTouchReceiverReading(measured(), INCREMENT), { kind: 'unknown' });
});

test('probeIosTouchReceiver: asks the hit test at the tap point with the app scope and signal', async () => {
  const signal = new AbortController().signal;
  const querySelector = vi.fn<ProbeQuery>(async () => ({
    found: false,
    touchReceiver: measured({ ...INCREMENT }),
  }));

  assert.deepEqual(await probe(querySelector, { signal }), { kind: 'target' });
  assert.deepEqual(querySelector.mock.calls[0]?.[0], {
    probe: 'touchReceiver',
    point: { x: 201, y: 232 },
    targetRect: TARGET,
    signal,
    options: { appBundleId: 'com.example.demo' },
    execution: { requestId: 'req-1' },
  });
});

test('probeIosTouchReceiver: a physical device reads only a nested touch control', async () => {
  const device = IOS_DEVICE;
  const querySelector = vi.fn<ProbeQuery>(async () => ({
    found: false,
    touchReceiver: measured({ identifier: 'row', rect: SCREEN }),
  }));

  assert.deepEqual(await probe(querySelector, { device }), { kind: 'inapplicable' });
  assert.equal(querySelector.mock.calls.length, 0);
  assert.equal((await probe(querySelector, { device, nestedTouchControl: true })).kind, 'other');
});

test('probeIosTouchReceiver: a failed read is unknown', async () => {
  const verdict = await probe(async () => {
    throw new AppError('COMMAND_FAILED', 'runner unavailable');
  });

  assert.deepEqual(verdict, { kind: 'unknown' });
});
