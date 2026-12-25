import assert from 'node:assert/strict';
import { test } from 'vitest';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { ref, selector } from './selector-read-utils.ts';
import { buildSettleTailEntries } from './settle.ts';
import { createSettleDevice } from './__tests__/settle-device-fixtures.ts';

// #5330: static `[text]` and scroll-container refs (`scroll-area`, `list`, `collection`,
// `table`) must not suppress the unchanged-interactive tail, and must rank behind controls
// and role-less pressables (`[other]`, `[group]`) before applying the 20-entry cap.

async function pressWithTrees(
  before: ReturnType<typeof makeSnapshotState>,
  after: ReturnType<typeof makeSnapshotState>,
  target: ReturnType<typeof ref> | ReturnType<typeof selector>,
) {
  let captures = 0;
  const device = createSettleDevice({
    stored: before,
    captureSnapshot: () => {
      captures += 1;
      return { snapshot: captures === 1 ? before : after };
    },
  });
  return await device.interactions.press(target, { session: 'default', settle: {} });
}

test('a text-only settled diff still attaches the unchanged interactive tail', async () => {
  const before = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'StaticText',
      label: 'Slide 1 title',
      rect: { x: 16, y: 80, width: 300, height: 24 },
    },
    {
      index: 1,
      depth: 0,
      type: 'StaticText',
      label: 'Slide 1 body',
      rect: { x: 16, y: 120, width: 300, height: 40 },
    },
    {
      index: 2,
      depth: 0,
      type: 'Button',
      label: 'Next',
      rect: { x: 16, y: 700, width: 300, height: 48 },
      hittable: true,
    },
  ]);
  const after = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'StaticText',
      label: 'Slide 2 title',
      rect: { x: 16, y: 80, width: 300, height: 24 },
    },
    {
      index: 1,
      depth: 0,
      type: 'StaticText',
      label: 'Slide 2 heading',
      rect: { x: 16, y: 112, width: 300, height: 24 },
    },
    {
      index: 2,
      depth: 0,
      type: 'StaticText',
      label: 'Slide 2 body',
      rect: { x: 16, y: 144, width: 300, height: 40 },
    },
    {
      index: 3,
      depth: 0,
      type: 'Button',
      label: 'Next',
      rect: { x: 16, y: 700, width: 300, height: 48 },
      hittable: true,
    },
  ]);

  const result = await pressWithTrees(before, after, ref('@e3'));
  const settle = result.settle;
  assert.ok(settle);
  assert.deepEqual(settle.diff?.summary, { additions: 3, removals: 2, unchanged: 1 });
  // Added static texts stay in the diff and are not repeated in the tail; the unchanged button surfaces.
  assert.deepEqual(settle.tail, [{ ref: 'e4', role: 'button', label: 'Next' }]);
  assert.equal(settle.tailTruncated, undefined);
});

test('a scroll-area-only settled diff still attaches the unchanged interactive tail', async () => {
  const before = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Submit',
      rect: { x: 16, y: 600, width: 300, height: 48 },
      hittable: true,
    },
  ]);
  const after = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'ScrollView',
      label: 'Results',
      rect: { x: 0, y: 80, width: 390, height: 480 },
    },
    {
      index: 1,
      depth: 0,
      type: 'Button',
      label: 'Submit',
      rect: { x: 16, y: 600, width: 300, height: 48 },
      hittable: true,
    },
  ]);

  const result = await pressWithTrees(before, after, selector('label=Submit'));
  const settle = result.settle;
  assert.ok(settle);
  assert.deepEqual(settle.diff?.summary, { additions: 1, removals: 0, unchanged: 1 });
  assert.deepEqual(settle.tail, [{ ref: 'e2', role: 'button', label: 'Submit' }]);
  assert.equal(settle.tailTruncated, undefined);
});

test.each(['covered', 'unmeasured'] as const)(
  'a newly %s button stays in the diff without hiding unchanged controls',
  async (hint) => {
    const next = {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Next',
      rect: { x: 16, y: 700, width: 300, height: 48 },
      hittable: true,
    };
    const other = {
      index: 1,
      depth: 0,
      type: 'Button',
      label: 'View all',
      rect: { x: 16, y: 80, width: 100, height: 44 },
      hittable: false,
    };
    const before = makeSnapshotState([next, other]);
    const after = makeSnapshotState([
      next,
      {
        ...other,
        presentationHints: [hint],
        ...(hint === 'covered'
          ? { interactionBlocked: 'covered' as const }
          : { rect: { ...other.rect, width: 0 } }),
      },
    ]);

    const { settle } = await pressWithTrees(before, after, ref('@e1'));
    const added = settle?.diff?.lines.find((line) => line.kind === 'added');
    assert.equal(added?.ref, 'e2');
    assert.deepEqual(settle?.tail, [{ ref: 'e1', role: 'button', label: 'Next' }]);
  },
);

test('an added actionable control still suppresses the unchanged interactive tail', async () => {
  const before = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'StaticText',
      label: 'Slide 1',
      rect: { x: 16, y: 80, width: 300, height: 24 },
    },
    {
      index: 1,
      depth: 0,
      type: 'Button',
      label: 'Next',
      rect: { x: 16, y: 700, width: 300, height: 48 },
      hittable: true,
    },
  ]);
  const after = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'StaticText',
      label: 'Slide 2',
      rect: { x: 16, y: 80, width: 300, height: 24 },
    },
    {
      index: 1,
      depth: 0,
      type: 'Button',
      label: 'Get started',
      rect: { x: 16, y: 620, width: 300, height: 48 },
      hittable: true,
    },
    {
      index: 2,
      depth: 0,
      type: 'Button',
      label: 'Next',
      rect: { x: 16, y: 700, width: 300, height: 48 },
      hittable: true,
    },
  ]);

  const result = await pressWithTrees(before, after, ref('@e2'));
  const settle = result.settle;
  assert.ok(settle);
  assert.deepEqual(settle.diff?.summary, { additions: 2, removals: 1, unchanged: 1 });
  assert.equal(settle.tail, undefined);
  assert.equal(settle.tailTruncated, undefined);
});

test('an added role-less [other] pressable still suppresses the unchanged interactive tail', async () => {
  const before = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Filter',
      rect: { x: 16, y: 700, width: 120, height: 44 },
      hittable: true,
    },
  ]);
  const after = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'StaticText',
      label: 'Filters',
      rect: { x: 16, y: 60, width: 200, height: 24 },
    },
    {
      index: 1,
      depth: 0,
      type: 'Other',
      label: 'All',
      rect: { x: 16, y: 100, width: 80, height: 36 },
      hittable: true,
    },
    {
      index: 2,
      depth: 0,
      type: 'Button',
      label: 'Filter',
      rect: { x: 16, y: 700, width: 120, height: 44 },
      hittable: true,
    },
  ]);

  const result = await pressWithTrees(before, after, ref('@e1'));
  const settle = result.settle;
  assert.ok(settle);
  assert.deepEqual(settle.diff?.summary, { additions: 2, removals: 0, unchanged: 1 });
  assert.equal(settle.tail, undefined);
  assert.equal(settle.tailTruncated, undefined);
});

test('controls and role-less [other] pressables beyond the 20th candidate rank ahead of text and scroll areas while keeping the 20-entry cap', () => {
  const nodes = makeSnapshotState([
    ...Array.from({ length: 18 }, (_, index) => ({
      index,
      depth: 0,
      type: 'StaticText',
      label: `Copy ${index}`,
      rect: { x: 16, y: index * 20, width: 300, height: 18 },
    })),
    ...Array.from({ length: 4 }, (_, offset) => ({
      index: 18 + offset,
      depth: 0,
      type: 'ScrollView',
      label: `Section ${offset}`,
      rect: { x: 0, y: 400 + offset * 40, width: 390, height: 36 },
    })),
    {
      index: 22,
      depth: 0,
      type: 'Other',
      label: 'All',
      rect: { x: 16, y: 560, width: 80, height: 36 },
      hittable: true,
    },
    {
      index: 23,
      depth: 0,
      type: 'Button',
      label: 'Continue',
      rect: { x: 16, y: 600, width: 300, height: 44 },
      hittable: true,
    },
    {
      index: 24,
      depth: 0,
      type: 'Switch',
      label: 'Notifications',
      rect: { x: 16, y: 660, width: 60, height: 32 },
      hittable: true,
    },
    {
      index: 25,
      depth: 0,
      type: 'StaticText',
      label: 'Footer note',
      rect: { x: 16, y: 770, width: 300, height: 18 },
    },
  ]).nodes;

  const result = buildSettleTailEntries(nodes, new Set());
  assert.ok(result.tail);
  assert.equal(result.tail.length, 20);
  assert.equal(result.tailTruncated, true);
  // Targets past the old 20-entry cutoff come first in tree order, including role-less [other] pressables.
  assert.deepEqual(result.tail.slice(0, 3), [
    { ref: 'e23', role: 'other', label: 'All' },
    { ref: 'e24', role: 'button', label: 'Continue' },
    { ref: 'e25', role: 'switch', label: 'Notifications' },
  ]);
  // Remaining 17 slots preserve tree order among non-target text/scroll entries.
  assert.deepEqual(
    result.tail.slice(3).map((entry) => entry.label),
    Array.from({ length: 17 }, (_, index) => `Copy ${index}`),
  );
});

test('dismissing an overlay with more than 20 unchanged candidates surfaces controls beyond the old cutoff', async () => {
  const shared = [
    ...Array.from({ length: 18 }, (_, index) => ({
      index,
      depth: 0,
      type: 'StaticText',
      label: `Feed title ${index}`,
      rect: { x: 16, y: index * 20, width: 300, height: 18 },
    })),
    ...Array.from({ length: 4 }, (_, offset) => ({
      index: 18 + offset,
      depth: 0,
      type: 'ScrollView',
      label: `Carousel ${offset}`,
      rect: { x: 0, y: 400 + offset * 40, width: 390, height: 36 },
    })),
    {
      index: 22,
      depth: 0,
      type: 'Other',
      label: 'All',
      rect: { x: 16, y: 700, width: 80, height: 36 },
      hittable: true,
    },
    {
      index: 23,
      depth: 0,
      type: 'Button',
      label: 'Compose',
      rect: { x: 300, y: 740, width: 64, height: 64 },
      hittable: true,
    },
  ];
  const before = makeSnapshotState([
    ...shared,
    {
      index: 24,
      depth: 0,
      type: 'Button',
      label: 'Got it',
      rect: { x: 100, y: 500, width: 120, height: 44 },
      hittable: true,
    },
  ]);
  const after = makeSnapshotState(shared);

  const result = await pressWithTrees(before, after, selector('label="Got it"'));
  const settle = result.settle;
  assert.ok(settle?.tail);
  assert.equal(settle.diff?.summary.additions, 0);
  assert.equal(settle.tail.length, 20);
  assert.equal(settle.tailTruncated, true);
  assert.deepEqual(settle.tail.slice(0, 2), [
    { ref: 'e23', role: 'other', label: 'All' },
    { ref: 'e24', role: 'button', label: 'Compose' },
  ]);
});

test('truncated diff with zero unchanged nodes does not emit truncated added text as a tail', async () => {
  const before = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Open list',
      rect: { x: 16, y: 20, width: 120, height: 44 },
      hittable: true,
    },
  ]);
  const after = makeSnapshotState(
    Array.from({ length: 90 }, (_, index) => ({
      index,
      depth: 0,
      type: 'StaticText',
      label: `Row ${index}`,
      rect: { x: 0, y: index * 20, width: 200, height: 18 },
    })),
  );

  const result = await pressWithTrees(before, after, selector('label="Open list"'));
  const settle = result.settle;
  assert.ok(settle?.diff);
  assert.equal(settle.diff.summary.unchanged, 0);
  assert.equal(settle.diff.truncated, true);
  assert.equal(settle.tail, undefined);
  assert.equal(settle.tailTruncated, undefined);
});

const TARGET_ROLE_CASES: ReadonlyArray<
  readonly [type: string, label: string, hittable?: boolean, heading?: true]
> = [
  ['Button', 'Confirm', true],
  // #3531: a header trait makes a button's kind `heading`; it is still a control, not copy.
  ['Button', 'Section toggle', true, true],
  ['Other', 'All', true],
  ['android.view.ViewGroup', 'Filter card', true],
  ['TextField', 'Email', true],
  ['android.widget.EditText', 'Search', true],
  // Android publishes hittable only for clickable or focusable views: pressable text.
  ['android.widget.TextView', 'Resend code', true],
];

for (const [type, label, hittable, heading] of TARGET_ROLE_CASES) {
  test(`target role ${type}${heading ? ' (heading)' : ''} suppresses the tail when added and ranks ahead of text`, async () => {
    const before = makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type: 'Button',
        label: 'Existing',
        rect: { x: 16, y: 700, width: 200, height: 44 },
        hittable: true,
      },
    ]);
    const after = makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type,
        label,
        rect: { x: 16, y: 120, width: 200, height: 44 },
        hittable,
        ...(heading ? { heading } : {}),
      },
      {
        index: 1,
        depth: 0,
        type: 'Button',
        label: 'Existing',
        rect: { x: 16, y: 700, width: 200, height: 44 },
        hittable: true,
      },
    ]);

    const result = await pressWithTrees(before, after, ref('@e1'));
    assert.equal(result.settle?.tail, undefined, `added ${type} must suppress the tail`);

    const ranked = buildSettleTailEntries(
      makeSnapshotState([
        {
          index: 0,
          depth: 0,
          type: 'StaticText',
          label: 'Heading copy',
          rect: { x: 16, y: 20, width: 200, height: 20 },
        },
        {
          index: 1,
          depth: 0,
          type,
          label,
          rect: { x: 16, y: 80, width: 200, height: 44 },
          hittable,
          ...(heading ? { heading } : {}),
        },
      ]).nodes,
      new Set(),
    );
    assert.equal(ranked.tail?.[0]?.label, label, `${type} must rank ahead of static text`);
  });
}

const NON_TARGET_ROLE_CASES: ReadonlyArray<
  readonly [type: string, label: string, hittable?: boolean, heading?: true]
> = [
  ['StaticText', 'Banner copy'],
  // #3531: a heading-flagged copy line publishes kind `heading`, and it is still static copy.
  ['android.widget.TextView', 'Section title', undefined, true],
  // iOS reports every visible StaticText as hittable, so hittable says nothing there.
  ['StaticText', 'Visible copy', true],
  ['android.widget.TextView', 'Android copy'],
  ['ScrollView', 'Feed scroll'],
  ['android.widget.HorizontalScrollView', 'Carousel scroll'],
  ['ListView', 'Items list'],
  ['CollectionView', 'Cards grid'],
  ['Table', 'Settings table'],
];

for (const [type, label, hittable, heading] of NON_TARGET_ROLE_CASES) {
  test(`non-target role ${type}${hittable ? ' (hittable)' : ''}${heading ? ' (heading)' : ''} does not suppress the tail when added and ranks after controls`, async () => {
    const before = makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type: 'Button',
        label: 'Next',
        rect: { x: 16, y: 700, width: 200, height: 44 },
        hittable: true,
      },
    ]);
    const after = makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type,
        label,
        rect: { x: 16, y: 80, width: 200, height: 44 },
        hittable,
        ...(heading ? { heading } : {}),
      },
      {
        index: 1,
        depth: 0,
        type: 'Button',
        label: 'Next',
        rect: { x: 16, y: 700, width: 200, height: 44 },
        hittable: true,
      },
    ]);

    const result = await pressWithTrees(before, after, ref('@e1'));
    assert.deepEqual(
      result.settle?.tail,
      [{ ref: 'e2', role: 'button', label: 'Next' }],
      `added ${type} must not suppress the tail`,
    );

    const ranked = buildSettleTailEntries(after.nodes, new Set());
    assert.equal(ranked.tail?.[0]?.label, 'Next', `button must rank ahead of ${type}`);
    assert.equal(ranked.tail?.[1]?.label, label);
  });
}

test.each(['covered', 'unmeasured'] as const)(
  'more than 80 %s rows cannot displace a new sheet button or real removals',
  async (hint) => {
    const rows = Array.from({ length: 90 }, (_, index) => ({
      index,
      depth: 0,
      type: 'StaticText',
      label: `Row ${index}`,
      rect: { x: 16, y: 80 + index * 4, width: 300, height: 4 },
    }));
    const trigger = {
      index: 90,
      depth: 0,
      type: 'Button',
      label: 'Open sheet',
      rect: { x: 16, y: 700, width: 120, height: 48 },
      hittable: true,
    };
    const obsolete = {
      index: 91,
      depth: 0,
      type: 'StaticText',
      label: 'Previous status',
      rect: { x: 16, y: 660, width: 100, height: 20 },
    };
    const before = makeSnapshotState([...rows, trigger, obsolete]);
    const after = makeSnapshotState([
      ...rows.map((row) => ({
        ...row,
        presentationHints: [hint],
        ...(hint === 'covered'
          ? { interactionBlocked: 'covered' as const }
          : { rect: { ...row.rect, width: 0 } }),
      })),
      trigger,
      {
        index: 91,
        depth: 0,
        type: 'Button',
        label: 'Sheet action',
        rect: { x: 16, y: 500, width: 100, height: 44 },
        hittable: true,
      },
    ]);
    const { settle } = await pressWithTrees(before, after, ref('@e91'));
    const diff = settle?.diff;
    assert.ok(diff);
    assert.deepEqual(diff.summary, { additions: 91, removals: 91, unchanged: 1 });
    const added = diff.lines.filter((line) => line.kind === 'added');
    assert.equal(added.length, 9);
    assert.ok(added.some((line) => line.ref === 'e92' && line.text.includes('Sheet action')));
    assert.deepEqual(
      diff.lines.filter((line) => line.kind === 'removed').map((line) => line.text),
      ['@e92 [text] "Previous status"'],
    );
    assert.equal(diff.truncated, true);
    assert.equal(settle?.tail, undefined);
  },
);

test('unchanged unmeasured controls and omitted additions do not appear in the tail', async () => {
  const before = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Next',
      rect: { x: 16, y: 700, width: 300, height: 48 },
      hittable: true,
    },
    {
      index: 1,
      depth: 0,
      type: 'Button',
      label: 'Unmeasured',
      rect: { x: 16, y: 80, width: 0, height: 44 },
      presentationHints: ['unmeasured'],
    },
  ]);
  const after = makeSnapshotState([
    ...before.nodes,
    ...Array.from({ length: 90 }, (_, offset) => ({
      index: offset + 2,
      depth: 0,
      type: 'StaticText',
      label: `New copy ${offset}`,
      rect: { x: 16, y: 120 + offset * 4, width: 300, height: 4 },
    })),
  ]);
  const { settle } = await pressWithTrees(before, after, ref('@e1'));
  assert.equal(settle?.diff?.truncated, true);
  assert.deepEqual(settle?.tail, [{ ref: 'e1', role: 'button', label: 'Next' }]);
});
