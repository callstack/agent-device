import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SnapshotAddressableNode } from '@agent-device/kernel/snapshot';
import { resolveFocusTarget, resolveNodeTouchPoint } from './node-touch-point.ts';

const ROOT: SnapshotAddressableNode = {
  index: 0,
  ref: 'e1',
  type: 'Application',
  rect: { x: 0, y: 0, width: 400, height: 800 },
};

function child(
  index: number,
  overrides: Partial<SnapshotAddressableNode>,
): SnapshotAddressableNode {
  return {
    index,
    ref: `e${index + 1}`,
    parentIndex: 0,
    rect: { x: 20, y: 100 + index * 60, width: 360, height: 40 },
    hittable: true,
    ...overrides,
  };
}

function resolve(
  located: SnapshotAddressableNode,
  resolved: SnapshotAddressableNode,
  nodes: SnapshotAddressableNode[],
) {
  return resolveFocusTarget({ located, resolved, nodes: [ROOT, ...nodes], platform: 'apple' });
}

test('an untyped child is not a text field, so it neither takes the focus nor counts', () => {
  const card = child(1, { type: 'Other', rect: { x: 0, y: 0, width: 400, height: 400 } });
  const untyped = [child(2, { parentIndex: 1 }), child(3, { parentIndex: 1 })];
  const target = resolve(card, card, [card, ...untyped]);
  assert.deepEqual(target, { kind: 'target', node: card });
});

test('a published editable fact makes an unrecognized type a text field', () => {
  const card = child(1, { type: 'Other', rect: { x: 0, y: 0, width: 400, height: 400 } });
  const editor = child(2, { parentIndex: 1, type: 'RichEditor', editable: true });
  assert.deepEqual(resolve(card, card, [card, editor]), { kind: 'target', node: editor });
});

test('a published editable fact keeps a read-only field out of the count', () => {
  const card = child(1, { type: 'Other', rect: { x: 0, y: 0, width: 400, height: 400 } });
  const readOnly = child(2, { parentIndex: 1, type: 'TextField', editable: false });
  const field = child(3, { parentIndex: 1, type: 'TextField' });
  assert.deepEqual(resolve(card, card, [card, readOnly, field]), { kind: 'target', node: field });
});

test('a matched field stays the target whatever it contains', () => {
  const host = child(1, { type: 'TextArea', rect: { x: 0, y: 0, width: 400, height: 400 } });
  const inner = [
    child(2, { parentIndex: 1, type: 'TextField' }),
    child(3, { parentIndex: 1, type: 'TextField' }),
  ];
  assert.deepEqual(resolve(host, host, [host, ...inner]), { kind: 'target', node: host });
});

test('fields under different controls each count, and nested ones count as their outermost', () => {
  const form = child(1, { type: 'Other', rect: { x: 0, y: 0, width: 400, height: 400 } });
  const search = child(2, { parentIndex: 1, type: 'SearchField' });
  const hosted = child(3, { parentIndex: 2, type: 'TextField' });
  const other = child(4, { parentIndex: 1, type: 'TextField' });
  assert.deepEqual(resolve(form, form, [form, search, hosted, other]), {
    kind: 'several-fields',
    fields: [search, other],
  });
});

test('a disabled field a same-rect wrapper resolved to refuses', () => {
  const wrapper = child(1, { type: 'android.widget.FrameLayout', hittable: false });
  const field = child(2, {
    parentIndex: 1,
    type: 'android.widget.EditText',
    rect: wrapper.rect,
    enabled: false,
  });
  const target = resolveFocusTarget({
    located: wrapper,
    resolved: field,
    nodes: [ROOT, wrapper, field],
    platform: 'android',
  });
  assert.deepEqual(target, { kind: 'disabled-field', node: field });
});

function labelInsideFieldBesideSiblings(fieldOverrides: Partial<SnapshotAddressableNode>) {
  const form = child(1, { type: 'Other', rect: { x: 0, y: 0, width: 400, height: 400 } });
  const field = child(2, { parentIndex: 1, type: 'TextView', hittable: false, ...fieldOverrides });
  const label = child(3, { parentIndex: 2, type: 'StaticText', hittable: false });
  const siblings = [
    child(4, { parentIndex: 1, type: 'TextField' }),
    child(5, { parentIndex: 1, type: 'TextField' }),
  ];
  return { form, field, label, nodes: [form, field, label, ...siblings] };
}

test('a label inside a disabled field refuses when promotion passes the field', () => {
  const { form, field, label, nodes } = labelInsideFieldBesideSiblings({ enabled: false });
  assert.deepEqual(resolve(label, form, nodes), { kind: 'disabled-field', node: field });
});

test('a label inside an enabled field aims at that field when promotion passes it', () => {
  const { form, field, label, nodes } = labelInsideFieldBesideSiblings({});
  assert.deepEqual(resolve(label, form, nodes), { kind: 'target', node: field });
});

test('a published password fact makes an unrecognized type a text field', () => {
  const card = child(1, { type: 'Other', rect: { x: 0, y: 0, width: 400, height: 400 } });
  const secret = child(2, { parentIndex: 1, type: 'Other', password: true });
  assert.deepEqual(resolve(card, card, [card, secret]), { kind: 'target', node: secret });
});

test.each([
  ['no rect', undefined],
  ['an empty rect', { x: 20, y: 200, width: 0, height: 0 }],
])('a field with %s neither takes the focus nor counts', (_name, rect) => {
  const card = child(1, { type: 'Other', rect: { x: 0, y: 0, width: 400, height: 400 } });
  const unmeasured = { ...child(2, { parentIndex: 1, type: 'TextField' }), rect };
  const field = child(3, { parentIndex: 1, type: 'TextField' });
  assert.deepEqual(resolve(card, card, [card, unmeasured, field]), { kind: 'target', node: field });
  assert.deepEqual(resolve(card, card, [card, unmeasured]), { kind: 'target', node: card });
});

test('android reads its own field types', () => {
  const row = child(1, {
    type: 'android.widget.LinearLayout',
    rect: { x: 0, y: 0, width: 400, height: 400 },
  });
  const field = child(2, { parentIndex: 1, type: 'android.widget.EditText' });
  const target = resolveFocusTarget({
    located: row,
    resolved: row,
    nodes: [ROOT, row, field],
    platform: 'android',
  });
  assert.deepEqual(target, { kind: 'target', node: field });
});

test('covered_by_interactive_descendants hint lists up to 5 actionable child refs and kinds with overflow', () => {
  const cell = child(1, {
    type: 'Cell',
    label: 'Account settings',
    rect: { x: 16, y: 200, width: 370, height: 64 },
  });
  const children = Array.from({ length: 7 }, (_, i) =>
    child(i + 2, {
      parentIndex: 1,
      type: i === 1 ? 'Switch' : 'Button',
      label: i === 0 ? 'password="alpha bravo"' : `Action ${i + 1}`,
      rect: { x: 20, y: 200 + i * 9, width: 362, height: 9 },
    }),
  );

  assert.throws(
    () =>
      resolveNodeTouchPoint(cell, [ROOT, cell, ...children], {
        invalidMessage: 'Ref @e2 has no usable bounds',
        blockedTargetLabel: 'Ref @e2',
        blockedTargetDetails: { ref: '@e2' },
        competitorRefsActionable: true,
      }),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'covered_by_interactive_descendants');
      assert.deepEqual(details?.competitorRefs, ['@e3', '@e4', '@e5', '@e6', '@e7']);
      assert.equal(details?.competitorCount, 7);
      assert.equal(
        details?.hint,
        'Act on one of its interactive children: @e3 button, @e4 switch, @e5 button, @e6 button, @e7 button, +2 more, or use a more specific selector. Every safely tappable region of the parent belongs to one of its child controls.',
      );
      return true;
    },
  );
});
