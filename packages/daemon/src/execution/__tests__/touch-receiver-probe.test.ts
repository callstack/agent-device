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
  options: { device?: DeviceInfo; signal?: AbortSignal } = {},
) {
  return probeIosTouchReceiver({
    session: { ...makeSession(options.device), appBundleId: 'com.example.demo' },
    target: { node: INCREMENT, point: { x: 201, y: 232 } },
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

// The payloads below were measured on an iPad Pro 13-inch (M5) simulator, iOS 27, with the #5378
// fixture: a container that owns the touch through its own gesture recognizer and is one
// accessibility element, and a child that covers the container and carries its own identifier.
// Fixture `elem-full-deco` gives the child nothing to do; UIKit delivers the touch to the container,
// which a raw coordinate tap at the target's center confirms. Fixture `elem-full-pressable` gives
// the child its own gesture recognizer; UIKit delivers the touch to the child, and the same tap
// confirms the child. Both children answer the hit test with an identifier and no label, at the
// container's own rect, so the two readings carry the same shape and differ only in their text.
// A press on either container refuses as covered, and no reading of these two chains tells the
// harmless child of the first fixture from the control of the second. #5378.
const MEASURED_SCREEN = { x: 0, y: 0, width: 1032, height: 1376 };

function measuredRecordedShape(params: {
  childIdentifier: string;
  targetIdentifier: string;
  targetLabel: string;
  rect: { x: number; y: number; width: number; height: number };
}) {
  const { childIdentifier, targetIdentifier, targetLabel, rect } = params;
  return {
    child: { identifier: childIdentifier, rect },
    target: { identifier: targetIdentifier, label: targetLabel, rect },
    reading: measured(
      { identifier: childIdentifier, rect },
      { identifier: targetIdentifier, label: targetLabel, rect },
      { rect: MEASURED_SCREEN },
    ),
  };
}

test('classifyTouchReceiverReading: the recorded child with nothing to do ends the walk', () => {
  const { child, target, reading } = measuredRecordedShape({
    childIdentifier: 'elem-full-deco-child',
    targetIdentifier: 'elem-full-deco-container',
    targetLabel: 'elem-full-deco container',
    rect: { x: 24, y: 186, width: 320, height: 88 },
  });

  assert.deepEqual(classifyTouchReceiverReading(reading, target), {
    kind: 'other',
    receiver: child,
  });
});

test('classifyTouchReceiverReading: the recorded child that owns the touch ends the walk', () => {
  const { child, target, reading } = measuredRecordedShape({
    childIdentifier: 'elem-full-pressable-child',
    targetIdentifier: 'elem-full-pressable-container',
    targetLabel: 'elem-full-pressable container',
    rect: { x: 24, y: 914, width: 320, height: 88 },
  });

  assert.deepEqual(classifyTouchReceiverReading(reading, target), {
    kind: 'other',
    receiver: child,
  });
});

test('classifyTouchReceiverReading: an unnamed ancestor host receiver confirms a named target', () => {
  const hostRect = { x: 0, y: 72, width: 402, height: 802 };
  const photoCell = {
    identifier: 'PXGGridLayout-Info',
    label: 'Photo, 30 March 2018, 21:14',
    rect: { x: 0, y: 120, width: 134, height: 134 },
  };
  const hostReceiver = { rect: hostRect };
  const hostAncestor = { type: 'Other', rect: hostRect };

  assert.deepEqual(
    classifyTouchReceiverReading(measured(hostReceiver), photoCell, undefined, [hostAncestor]),
    { kind: 'target' },
  );
  assert.deepEqual(
    classifyTouchReceiverReading(
      measured({ rect: { ...hostRect, y: hostRect.y + 0.5 } }),
      photoCell,
      undefined,
      [hostAncestor],
    ),
    { kind: 'target' },
  );
});

test('classifyTouchReceiverReading: an unnamed non-ancestor overlay containing the target is still other', () => {
  const hostRect = { x: 0, y: 72, width: 402, height: 802 };
  const photoCell = {
    identifier: 'PXGGridLayout-Info',
    label: 'Photo, 30 March 2018, 21:14',
    rect: { x: 0, y: 120, width: 134, height: 134 },
  };
  const overlay = { rect: hostRect };

  assert.deepEqual(classifyTouchReceiverReading(measured(overlay), photoCell, undefined, []), {
    kind: 'other',
    receiver: overlay,
  });
  // Window / Cell ancestors or an unnamed cover in front of the host view do not confirm.
  assert.deepEqual(
    classifyTouchReceiverReading(measured({ rect: SCREEN }), photoCell, undefined, [
      { type: 'Window', rect: SCREEN },
    ]),
    { kind: 'other', receiver: { rect: SCREEN } },
  );
  assert.deepEqual(
    classifyTouchReceiverReading(measured(overlay), photoCell, undefined, [
      { type: 'Cell', rect: hostRect },
    ]),
    { kind: 'other', receiver: overlay },
  );
  const centerCover = { rect: { x: 40, y: 160, width: 50, height: 50 } };
  assert.deepEqual(
    classifyTouchReceiverReading(measured(centerCover, overlay), photoCell, undefined, [
      { type: 'Other', rect: hostRect },
    ]),
    { kind: 'other', receiver: centerCover },
  );
  const toast = { label: 'Saving', rect: { x: 40, y: 160, width: 50, height: 50 } };
  assert.deepEqual(
    classifyTouchReceiverReading(measured(toast, overlay), photoCell, undefined, [
      { type: 'Other', rect: hostRect },
    ]),
    { kind: 'other', receiver: toast },
  );
  // A different-identifier or named element later in the chain prevents host fallback.
  assert.deepEqual(
    classifyTouchReceiverReading(
      measured(overlay, { identifier: 'settle-overlay-panel', rect: SCREEN }),
      photoCell,
      undefined,
      [{ type: 'Other', rect: hostRect }],
    ),
    { kind: 'other', receiver: overlay },
  );
  assert.deepEqual(
    classifyTouchReceiverReading(
      measured(overlay, { label: 'Overlay', rect: SCREEN }),
      photoCell,
      undefined,
      [{ type: 'Other', rect: hostRect }],
    ),
    { kind: 'other', receiver: overlay },
  );
  // A target-sized unnamed overlay matching a target-sized unnamed Other ancestor does not confirm.
  const sameSizeOverlay = { rect: photoCell.rect };
  assert.deepEqual(
    classifyTouchReceiverReading(measured(sameSizeOverlay), photoCell, undefined, [
      { type: 'Other', rect: photoCell.rect },
    ]),
    { kind: 'other', receiver: sameSizeOverlay },
  );
  // A non-Other unnamed container ancestor does not confirm the target.
  assert.deepEqual(
    classifyTouchReceiverReading(measured(overlay), photoCell, undefined, [
      { type: 'ScrollView', rect: hostRect },
    ]),
    { kind: 'other', receiver: overlay },
  );
});

test('classifyTouchReceiverReading: a named different-identifier overlay still gives other with host ancestors', () => {
  const hostRect = { x: 0, y: 72, width: 402, height: 802 };
  const photoCell = {
    identifier: 'PXGGridLayout-Info',
    label: 'Photo, 30 March 2018, 21:14',
    rect: { x: 0, y: 120, width: 134, height: 134 },
  };
  const overlay = { identifier: 'settle-overlay-panel', rect: hostRect };

  assert.deepEqual(
    classifyTouchReceiverReading(measured(overlay), photoCell, undefined, [
      { type: 'Other', rect: hostRect },
    ]),
    { kind: 'other', receiver: overlay },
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

test('probeIosTouchReceiver: a physical device reads every press', async () => {
  const querySelector = vi.fn<ProbeQuery>(async () => ({
    found: false,
    touchReceiver: measured({ identifier: 'row', rect: SCREEN }),
  }));

  assert.equal((await probe(querySelector, { device: IOS_DEVICE })).kind, 'other');
  assert.equal(querySelector.mock.calls.length, 1);
});

test('probeIosTouchReceiver: forwards target ancestors to classification without sending them to the runner', async () => {
  const hostRect = { x: 0, y: 72, width: 402, height: 802 };
  const querySelector = vi.fn<ProbeQuery>(async () => ({
    found: false,
    touchReceiver: measured({ rect: hostRect }),
  }));

  const verdict = await probeIosTouchReceiver({
    session: { ...makeSession(), appBundleId: 'com.example.demo' },
    target: {
      node: INCREMENT,
      point: { x: 201, y: 232 },
      ancestors: [{ type: 'Other', rect: hostRect }],
    },
    querySelector,
    execution: { requestId: 'req-1' },
  });

  assert.deepEqual(verdict, { kind: 'target' });
  assert.deepEqual(querySelector.mock.calls[0]?.[0], {
    probe: 'touchReceiver',
    point: { x: 201, y: 232 },
    targetRect: TARGET,
    options: { appBundleId: 'com.example.demo' },
    execution: { requestId: 'req-1' },
  });
});

test('probeIosTouchReceiver: a failed read is unknown', async () => {
  const verdict = await probe(async () => {
    throw new AppError('COMMAND_FAILED', 'runner unavailable');
  });

  assert.deepEqual(verdict, { kind: 'unknown' });
});

test('a same-frame menu must be the identified hit or the anonymous hit’s immediate parent', () => {
  const button = { type: 'Button', rect: TARGET };
  const menu = {
    type: 'PopUpButton',
    identifier: 'league.page',
    label: ' Portfolio  options ',
    rect: { ...TARGET, x: 23, width: 355 },
  };
  const hit = {
    identifier: ' league.page ',
    label: 'Portfolio options',
    rect: { ...TARGET, y: 211 },
  };
  assert.equal(classifyTouchReceiverReading(measured(hit), button, menu).kind, 'target');
  assert.equal(
    classifyTouchReceiverReading(measured({ rect: TARGET }, hit), button, menu).kind,
    'target',
  );
  assert.equal(
    classifyTouchReceiverReading(measured({ rect: TARGET }), button, { ...menu, rect: SCREEN })
      .kind,
    'target',
  );
  for (const other of [
    { ...hit, identifier: 'cover' },
    { ...hit, identifier: '' },
    { ...hit, label: 'other' },
    { ...hit, rect: SCREEN },
    { rect: SCREEN },
  ]) {
    assert.equal(classifyTouchReceiverReading(measured(other, hit), button, menu).kind, 'other');
  }
  for (const parent of [
    { ...menu, rect: SCREEN },
    { ...menu, rect: undefined },
    { ...menu, type: 'Other' },
    { ...menu, identifier: '' },
    undefined,
  ]) {
    assert.equal(classifyTouchReceiverReading(measured(hit), button, parent).kind, 'other');
  }
  assert.equal(
    classifyTouchReceiverReading(measured(hit), { ...button, identifier: 'edit' }, menu).kind,
    'other',
  );
});
