import assert from 'node:assert/strict';
import { test } from 'vitest';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { selector } from './selector-read-utils.ts';
import { buildSettleTailEntries } from './settle.ts';
import { createSettleDevice } from './__tests__/settle-device-fixtures.ts';

// #5330: static content (text, scroll areas) on the diff's added lines must not hide the
// unchanged control the caller presses next, and must not crowd it out of the capped tail.

test('a text-only addition does not suppress the unchanged interactive tail (#5330)', async () => {
  const slide = (prefix: string) => [
    {
      index: 0,
      depth: 0,
      type: 'StaticText',
      label: `${prefix} title`,
      rect: { x: 10, y: 20, width: 300, height: 30 },
    },
    {
      index: 1,
      depth: 0,
      type: 'StaticText',
      label: `${prefix} body`,
      rect: { x: 10, y: 60, width: 300, height: 60 },
    },
    {
      index: 2,
      depth: 0,
      type: 'ScrollView',
      label: `${prefix} carousel`,
      rect: { x: 0, y: 0, width: 320, height: 400 },
    },
    {
      index: 3,
      depth: 0,
      type: 'Button',
      label: 'Next',
      rect: { x: 10, y: 500, width: 100, height: 40 },
      hittable: true,
    },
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
  assert.equal(settle.diff?.summary.additions, 3);
  assert.deepEqual(settle.tail, [{ ref: 'e4', role: 'button', label: 'Next' }]);
});

test('the unchanged interactive tail ranks actionable controls ahead of static nodes before the cap (#5330)', () => {
  const settledNodes = makeSnapshotState([
    ...Array.from({ length: 25 }, (_, index) => ({
      index,
      depth: 0,
      type: index % 5 === 0 ? 'ScrollView' : 'StaticText',
      label: `Static ${index}`,
      rect: { x: 0, y: index * 20, width: 100, height: 20 },
    })),
    {
      index: 25,
      depth: 0,
      type: 'Button',
      label: 'Continue',
      rect: { x: 0, y: 600, width: 100, height: 40 },
      hittable: true,
    },
  ]).nodes;

  const result = buildSettleTailEntries(settledNodes, new Set());

  assert.equal(result.tail?.length, 20);
  assert.equal(result.tailTruncated, true);
  assert.deepEqual(result.tail?.at(-1), { ref: 'e26', role: 'button', label: 'Continue' });
});
