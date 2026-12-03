import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { selector } from './selector-read-utils.ts';
import { createSettleDevice } from './__tests__/settle-device-fixtures.ts';

function settleNode(
  index: number,
  type: string,
  label: string,
  y: number,
  hittable = false,
): RawSnapshotNode {
  return {
    index,
    depth: 0,
    type,
    label,
    rect: { x: 0, y, width: 100, height: 40 },
    ...(hittable ? { hittable: true } : {}),
  };
}

test('a text-only settled diff still attaches the unchanged interactive tail (#5330)', async () => {
  // "Next" persists across slides; the swap only adds/removes static text,
  // which must not make the diff self-sufficient.
  const slide = (title: string) => [
    settleNode(0, 'Button', 'Next', 260, true),
    settleNode(1, 'StaticText', `${title} title`, 20),
    settleNode(2, 'StaticText', `${title} body`, 60),
  ];
  const before = makeSnapshotState(slide('Slide 1'));
  const after = makeSnapshotState(slide('Slide 2'));
  let captures = 0;
  const device = createSettleDevice({
    stored: before,
    captureSnapshot: () => {
      captures += 1;
      return { snapshot: captures === 1 ? before : after };
    },
  });

  const result = await device.interactions.press(selector('label=Next'), {
    session: 'default',
    settle: {},
  });

  const settle = result.settle;
  assert.ok(settle);
  assert.deepEqual(settle.tail, [{ ref: 'e1', role: 'button', label: 'Next' }]);
  assert.equal(settle.tailTruncated, undefined);
});

test('the tail ranks actionable controls ahead of content-only roles before the cap (#5330)', async () => {
  // Twelve buttons sit below twelve static texts in tree order; once the
  // 20-entry cap binds it must keep every button (#5330).
  const texts = Array.from({ length: 12 }, (_, index) =>
    settleNode(index, 'StaticText', `Note ${index}`, index * 20),
  );
  const buttons = Array.from({ length: 12 }, (_, index) =>
    settleNode(12 + index, 'Button', `Row ${index}`, 240 + index * 40, true),
  );
  const before = makeSnapshotState([
    ...texts,
    ...buttons,
    settleNode(24, 'Button', 'Modal 0', 760, true),
  ]);
  const after = makeSnapshotState([...texts, ...buttons]);
  let captures = 0;
  const device = createSettleDevice({
    stored: before,
    captureSnapshot: () => {
      captures += 1;
      return { snapshot: captures === 1 ? before : after };
    },
  });

  const result = await device.interactions.press(selector('label="Modal 0"'), {
    session: 'default',
    settle: {},
  });

  const settle = result.settle;
  assert.ok(settle);
  const labels = (settle.tail ?? []).map((entry) => entry.label);
  assert.equal(settle.tail?.length, 20);
  assert.equal(settle.tailTruncated, true);
  for (let index = 0; index < 12; index += 1) {
    assert.ok(labels.includes(`Row ${index}`), `button beyond the old cutoff must survive`);
  }
  assert.deepEqual(
    (settle.tail ?? []).slice(0, 12).map((entry) => entry.role),
    Array.from({ length: 12 }, () => 'button'),
  );
});

test('a text view and an android hittable TextView rank with controls under the cap (#5330)', async () => {
  // Both are controls wearing text-ish roles: an iOS TextView/textarea is
  // fillable, and an Android TextView reported hittable is clickable —
  // neither may be cut below a static-text pile when the cap binds.
  const texts = Array.from({ length: 12 }, (_, index) =>
    settleNode(index, 'StaticText', `Note ${index}`, index * 20),
  );
  const views = [
    settleNode(12, 'XCUIElementTypeTextView', 'Editor 0', 240),
    settleNode(13, 'android.widget.TextView', 'Tap for details', 280, true),
  ];
  const buttons = Array.from({ length: 7 }, (_, index) =>
    settleNode(14 + index, 'Button', `Row ${index}`, 320 + index * 40, true),
  );
  const before = makeSnapshotState([
    ...texts,
    ...views,
    ...buttons,
    settleNode(99, 'Button', 'Modal 0', 900, true),
  ]);
  const after = makeSnapshotState([...texts, ...views, ...buttons]);
  let captures = 0;
  const device = createSettleDevice({
    stored: before,
    captureSnapshot: () => {
      captures += 1;
      return { snapshot: captures === 1 ? before : after };
    },
  });

  const result = await device.interactions.press(selector('label="Modal 0"'), {
    session: 'default',
    settle: {},
  });

  const settle = result.settle;
  assert.ok(settle);
  const labels = (settle.tail ?? []).map((entry) => entry.label);
  assert.equal(settle.tail?.length, 20);
  assert.equal(settle.tailTruncated, true);
  for (const label of ['Editor 0', 'Tap for details', 'Row 0', 'Row 6']) {
    assert.ok(labels.includes(label), `control must survive the cap: ${labels.join(', ')}`);
  }
  assert.match(labels[19] ?? '', /^Note /);
});
