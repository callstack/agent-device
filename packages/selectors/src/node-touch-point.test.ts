import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SnapshotAddressableNode, SnapshotNode } from '@agent-device/kernel/snapshot';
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

function cellCoveredByButtons(buttons: Array<Partial<SnapshotNode>>): {
  cell: SnapshotAddressableNode;
  nodes: SnapshotNode[];
} {
  const cell = child(1, {
    type: 'Cell',
    label: 'Shared limit, 1 app · 1 website, Limit 30m shared',
    rect: { x: 16, y: 200, width: 370, height: 64 },
  });
  const children: SnapshotNode[] = buttons.map((overrides, offset) => ({
    index: offset + 2,
    ref: `e${offset + 3}`,
    parentIndex: 1,
    type: 'Button',
    rect: { x: 24, y: 204, width: 354, height: 56 },
    hittable: true,
    ...overrides,
  }));
  return { cell, nodes: [ROOT, cell, ...children] };
}

test('covered_by_interactive_descendants hint names the actionable child ref, kind, and label', () => {
  const { cell, nodes } = cellCoveredByButtons([
    { label: 'Shared limit, 1 app · 1 website, Limit 30m shared' },
  ]);

  assert.throws(
    () =>
      resolveNodeTouchPoint(cell, nodes, {
        invalidMessage: 'Ref @e2 has no usable bounds',
        blockedTargetLabel: 'Ref @e2',
        blockedTargetDetails: { ref: '@e2' },
        competitorRefsActionable: true,
      }),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'covered_by_interactive_descendants');
      assert.deepEqual(details?.competitorRefs, ['@e3']);
      assert.equal(details?.competitorCount, 1);
      assert.equal(
        details?.hint,
        'Tap its interactive child @e3 [button] "Shared limit, 1 app · 1 website, Limit 30m shared", or use a more specific selector. Every safely tappable region of the parent belongs to one of its child controls.',
      );
      return true;
    },
  );
});

test('covered_by_interactive_descendants hint omits quotes for an unlabeled actionable child', () => {
  const { cell, nodes } = cellCoveredByButtons([{ type: 'Switch' }]);

  assert.throws(
    () =>
      resolveNodeTouchPoint(cell, nodes, {
        invalidMessage: 'Ref @e2 has no usable bounds',
        blockedTargetLabel: 'Ref @e2',
        blockedTargetDetails: { ref: '@e2' },
        competitorRefsActionable: true,
      }),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(
        details?.hint,
        'Tap its interactive child @e3 [switch], or use a more specific selector. Every safely tappable region of the parent belongs to one of its child controls.',
      );
      return true;
    },
  );
});

test('covered_by_interactive_descendants hint bounds actionable child list to 5 with overflow count', () => {
  const { cell, nodes } = cellCoveredByButtons(
    Array.from({ length: 7 }, (_, i) => ({
      label: `Action ${i + 1}`,
      rect: { x: 20, y: 200 + i * 9, width: 362, height: 9 },
    })),
  );

  assert.throws(
    () =>
      resolveNodeTouchPoint(cell, nodes, {
        invalidMessage: 'Ref @e2 has no usable bounds',
        blockedTargetLabel: 'Ref @e2',
        blockedTargetDetails: { ref: '@e2' },
        competitorRefsActionable: true,
      }),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(
        details?.hint,
        'Tap one of its interactive children (@e3 [button] "Action 1", @e4 [button] "Action 2", @e5 [button] "Action 3", @e6 [button] "Action 4", @e7 [button] "Action 5"; +2 more), or use a more specific selector. Every safely tappable region of the parent belongs to one of its child controls.',
      );
      return true;
    },
  );
});

test('covered_by_interactive_descendants hint describes named children without @refs when refs are not actionable', () => {
  const single = cellCoveredByButtons([{ label: 'Shared limit' }]);
  assert.throws(
    () =>
      resolveNodeTouchPoint(single.cell, single.nodes, {
        invalidMessage: 'Selector invalid',
        blockedTargetLabel: 'Selector label=Cell',
        blockedTargetDetails: { selector: 'label=Cell' },
        shellQuotedSelector: 'label=Cell',
      }),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(
        details?.hint,
        'Tap its interactive child (button "Shared limit") using a more specific selector, or run snapshot -i to inspect its ref. Every safely tappable region of the parent belongs to one of its child controls.',
      );
      assert.doesNotMatch(String(details?.hint), /@e\d+/);
      return true;
    },
  );

  const multiple = cellCoveredByButtons([
    { label: 'Save', rect: { x: 20, y: 202, width: 175, height: 60 } },
    { type: 'Switch', rect: { x: 200, y: 202, width: 180, height: 60 } },
  ]);
  assert.throws(
    () =>
      resolveNodeTouchPoint(multiple.cell, multiple.nodes, {
        invalidMessage: 'Selector invalid',
        blockedTargetLabel: 'Selector label=Cell',
        blockedTargetDetails: { selector: 'label=Cell' },
        shellQuotedSelector: 'label=Cell',
      }),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(
        details?.hint,
        'Tap one of its interactive children (button "Save", switch) using a more specific selector, or run snapshot -i to inspect their refs. Every safely tappable region of the parent belongs to one of its child controls.',
      );
      return true;
    },
  );
});

test('covered_by_interactive_descendants hint falls back to generic guidance when non-actionable children are unlabeled or ref-less', () => {
  const unlabeled = cellCoveredByButtons([{ type: 'Switch' }]);
  assert.throws(
    () =>
      resolveNodeTouchPoint(unlabeled.cell, unlabeled.nodes, {
        invalidMessage: 'Selector invalid',
        blockedTargetLabel: 'Selector label=Cell',
        blockedTargetDetails: { selector: 'label=Cell' },
        shellQuotedSelector: 'label=Cell',
      }),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(
        details?.hint,
        'Tap the specific interactive child you intend, or use a more specific selector. Every safely tappable region of the parent belongs to one of its child controls.',
      );
      return true;
    },
  );

  const refless = cellCoveredByButtons([{ ref: undefined, label: 'Hidden ref' }]);
  assert.throws(
    () =>
      resolveNodeTouchPoint(refless.cell, refless.nodes, {
        invalidMessage: 'Ref @e2 has no usable bounds',
        blockedTargetLabel: 'Ref @e2',
        blockedTargetDetails: { ref: '@e2' },
        competitorRefsActionable: true,
      }),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(
        details?.hint,
        'Tap the specific interactive child you intend, or use a more specific selector. Every safely tappable region of the parent belongs to one of its child controls.',
      );
      return true;
    },
  );
});

test('covered_by_interactive_descendants hint collapses whitespace, strips quotes, and bounds long labels', () => {
  const longLabel = `Line 1\n  "Quoted" ${'a'.repeat(90)}`;
  const { cell, nodes } = cellCoveredByButtons([{ label: longLabel }]);

  assert.throws(
    () =>
      resolveNodeTouchPoint(cell, nodes, {
        invalidMessage: 'Ref @e2 has no usable bounds',
        blockedTargetLabel: 'Ref @e2',
        blockedTargetDetails: { ref: '@e2' },
        competitorRefsActionable: true,
      }),
    (error: unknown) => {
      const hint = String((error as { details?: Record<string, unknown> }).details?.hint);
      assert.doesNotMatch(hint, /[\r\n]/);
      const match = /@e3 \[button\] "([^"]+)"/.exec(hint);
      assert.ok(match?.[1]);
      assert.ok(match[1].startsWith('Line 1 Quoted '));
      assert.ok(match[1].endsWith('…'));
      assert.ok(match[1].length <= 80);
      return true;
    },
  );
});
