import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import type { SnapshotResult } from '@agent-device/contracts/interactor-types';
import { DEFAULT_SCROLL_UNTIL_PASSES } from '@agent-device/contracts/scroll-command';
import {
  defaultListPass,
  formatScrollUntilMessage,
  runScrollUntilVisible,
} from './scroll-until.ts';

/** The provenance every `SnapshotResult` carries; the fields under test are the rest. */
function capture(fields: Partial<SnapshotResult>): SnapshotResult {
  return { backend: 'xctest', producer: 'runner', ...fields } as SnapshotResult;
}

/**
 * Counts the visibility indexes a pass materializes. A verdict cannot tell one index from one per
 * candidate — both answer the same — so the pass shape needs the count to be testable at all.
 */
const visibilityIndexes = vi.hoisted(() => ({ built: 0 }));

vi.mock('@agent-device/contracts/snapshot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/contracts/snapshot')>();
  return {
    ...actual,
    createSnapshotVisibility: (
      nodes: Parameters<typeof actual.createSnapshotVisibility>[0],
      probe: Parameters<typeof actual.createSnapshotVisibility>[1],
    ) => {
      visibilityIndexes.built += 1;
      return actual.createSnapshotVisibility(nodes, probe);
    },
  };
});

const VIEWPORT = { x: 0, y: 0, width: 400, height: 800 };
const SPARSE = { state: 'sparse', backend: 'tree', reason: 'AX bridge unavailable' } as const;

/** The Application + ScrollView scaffold every tree here hangs its rows off. */
function scrollable(...rows: SnapshotNode[]): SnapshotNode[] {
  return [
    { index: 0, ref: 'e1', type: 'Application', rect: VIEWPORT } as SnapshotNode,
    { index: 1, parentIndex: 0, ref: 'e2', type: 'ScrollView', rect: VIEWPORT } as SnapshotNode,
    ...rows,
  ];
}

/** One row of the scrollable, at `y`. */
function row(index: number, y: number, label = 'Email'): SnapshotNode {
  return {
    index,
    parentIndex: 1,
    ref: `e${index + 1}`,
    type: 'TextField',
    label,
    rect: { x: 0, y, width: 400, height: 40 },
  } as SnapshotNode;
}

/** A scrollable whose single row sits at `rowY`; below 800 is off-screen with content beneath. */
function tree(rowY: number, label = 'Email'): SnapshotNode[] {
  return scrollable(row(2, rowY, label));
}

/**
 * Two rows sharing one label, the document-order head at `firstY`. A loop that stops on the head and
 * one that asks every candidate are distinguishable here.
 */
function twinTree(firstY: number, secondY: number): SnapshotNode[] {
  return scrollable(row(2, firstY), row(3, secondY));
}

async function run(params: {
  captures: SnapshotResult[];
  selector?: string;
  passLimit?: number;
  onScroll?: () => void;
}) {
  let index = 0;
  return await runScrollUntilVisible({
    selector: params.selector ?? 'label=Email',
    direction: 'down',
    platform: 'ios',
    avoidOverlays: true,
    ...(params.passLimit === undefined ? {} : { passLimit: params.passLimit }),
    capture: async () => params.captures[Math.min(index++, params.captures.length - 1)]!,
    scroll: async () => {
      params.onScroll?.();
      return { pixels: 480 };
    },
  });
}

test('an already visible target costs one capture and no gesture', async () => {
  let scrolls = 0;
  const result = await run({
    captures: [capture({ nodes: tree(200) })],
    onScroll: () => (scrolls += 1),
  });
  assert.equal(result.passes, 0);
  assert.equal(scrolls, 0);
  assert.equal(result.result, undefined);
});

test('passes repeat until the selector is on screen, and the last gesture is reported', async () => {
  let scrolls = 0;
  const result = await run({
    captures: [tree(2400), tree(1600), tree(200)].map((nodes) => capture({ nodes })),
    onScroll: () => (scrolls += 1),
  });
  assert.equal(result.passes, 2);
  assert.equal(scrolls, 2);
  assert.deepEqual(result.result, { pixels: 480 });
});

test.each(['collection', 'ScrollView'])(
  'virtualized %s reaches rows that appear only after scrolling',
  async (type) => {
    const frame = (label: string) => {
      const nodes = tree(200, label);
      nodes[1]!.type = type;
      return capture({ nodes });
    };
    let scrolls = 0;
    const result = await run({
      captures: [frame('Row 1'), frame('Row 30'), frame('Email')],
      onScroll: () => (scrolls += 1),
    });
    assert.equal(result.passes, 2);
    assert.equal(scrolls, 2);
  },
);

/**
 * A target below the fold is present but not visible. Stopping on presence would leave the caller
 * with a row it cannot act on, which is the whole reason the check asks about the viewport.
 */
test('a present but scrolled-out target does not end the loop', async () => {
  await assert.rejects(
    () => run({ captures: [capture({ nodes: tree(2400) })], passLimit: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'scroll_until_pass_limit');
      return true;
    },
  );
});

/**
 * The loop stops on a visible row that is NOT the document-order head, which is what asking every
 * candidate rather than the resolved target buys.
 */
test('a visible row sharing its selector with a scrolled-out twin stops the loop', async () => {
  let scrolls = 0;
  const result = await run({
    captures: [capture({ nodes: twinTree(-400, 200) })],
    onScroll: () => (scrolls += 1),
  });
  assert.equal(result.passes, 0);
  assert.equal(scrolls, 0);
});

/**
 * One pass, two candidates, one index. The twin verdicts above stay green with an index rebuilt per
 * candidate, so this count is what actually pins where the index is built.
 */
test('a pass materializes one visibility index for the candidates it asks', async () => {
  visibilityIndexes.built = 0;
  const result = await run({ captures: [capture({ nodes: twinTree(-400, 200) })] });
  assert.equal(result.passes, 0);
  assert.equal(visibilityIndexes.built, 1);
});

/** The closest negative: every row sharing the selector is scrolled out, so nothing has arrived. */
test('rows that are all scrolled out keep the loop scrolling', async () => {
  await assert.rejects(
    () => run({ captures: [capture({ nodes: twinTree(2400, 2800) })], passLimit: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'scroll_until_pass_limit');
      return true;
    },
  );
});

/**
 * The stuck-container defect: content below the fold, so the edge analyzer says "keep going", but the
 * gesture never moves this scroller, so every capture is identical. Without a progress check this
 * flings the whole 12-pass budget; with it, the loop gives up after two and says why.
 */
test('a vertical scroll that moves nothing gives up early instead of spending the full budget', async () => {
  let scrolls = 0;
  await assert.rejects(
    () =>
      run({
        // Same tree every pass: the Email row is below the fold (hidden content below → keeps
        // scrolling), never becomes visible, and nothing on screen shifts between captures.
        captures: [capture({ nodes: tree(2400) })],
        onScroll: () => (scrolls += 1),
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'scroll_until_no_progress');
      assert.equal(error.details?.passes, 3);
      const hint = String(error.details?.hint);
      assert.match(hint, /may have ended, or the scroll may not be reaching this container/);
      assert.match(hint, /Check the selector.*gesture pan.*swipe x1 y1 x2 y2.*fling can coast/);
      return true;
    },
  );
  assert.equal(scrolls, 3);
});

test('unchanged visible content stops after gestures show no progress', async () => {
  let scrolls = 0;
  await assert.rejects(
    () =>
      run({
        // The row is on screen, so nothing is hidden below and the selector matches nothing.
        captures: [capture({ nodes: tree(200, 'Other') })],
        onScroll: () => (scrolls += 1),
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'scroll_until_no_progress');
      assert.equal(error.details?.passes, 3);
      return true;
    },
  );
  assert.equal(scrolls, 3);
});

test('an unchanged collection without a scroll marker reports no progress', async () => {
  const nodes = tree(200, 'Other');
  nodes[1]!.type = 'collection';
  await assert.rejects(
    () => run({ captures: [capture({ nodes })] }),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'scroll_until_no_progress' &&
      error.details?.passes === 3,
  );
});

test('content that moved and then stops reports the end of content', async () => {
  const frames = [tree(400, 'Other'), tree(200, 'Other')].map((nodes) => capture({ nodes }));
  await assert.rejects(
    () => run({ captures: frames }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'scroll_until_edge_reached');
      assert.match(String(error.details?.hint), /another screen/);
      return true;
    },
  );
});

test('a non-scrollable screen stops after repeated unchanged observations', async () => {
  const nodes = tree(200, 'Other').filter((node) => node.index !== 1);
  nodes[1]!.parentIndex = 0;
  let scrolls = 0;
  await assert.rejects(
    () => run({ captures: [capture({ nodes })], onScroll: () => (scrolls += 1) }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'scroll_until_no_progress',
  );
  assert.equal(scrolls, 3);
});

test('changes outside a stuck scroll container do not imply scrolling', async () => {
  const frame = (label: string) =>
    capture({ nodes: [...tree(200, 'Other'), { ...row(3, 100, label), parentIndex: 0 }] });
  await assert.rejects(
    () => run({ captures: [frame('Clock 1'), frame('Clock 2')] }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'scroll_until_no_progress',
  );
});

test('changes in a tree without a scroll container do not imply scrolling', async () => {
  const frame = (label: string) => {
    const nodes = tree(200, label).filter((node) => node.index !== 1);
    nodes[1]!.parentIndex = 0;
    return capture({ nodes });
  };
  await assert.rejects(
    () => run({ captures: [frame('Clock 1'), frame('Clock 2')] }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'scroll_until_no_progress',
  );
});

test('a horizontal scroll has no edge signal and is bounded by the budget alone', async () => {
  let scrolls = 0;
  await assert.rejects(
    () =>
      runScrollUntilVisible({
        selector: 'label=Missing',
        direction: 'right',
        platform: 'ios',
        avoidOverlays: true,
        passLimit: 3,
        capture: async () => capture({ nodes: tree(200) }),
        scroll: async () => {
          scrolls += 1;
          return {};
        },
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'scroll_until_pass_limit');
      assert.equal(error.details?.passes, 3);
      return true;
    },
  );
  assert.equal(scrolls, 3);
});

test('the default budget is the shared constant', async () => {
  await assert.rejects(
    () =>
      runScrollUntilVisible({
        selector: 'label=Missing',
        direction: 'right',
        platform: 'ios',
        avoidOverlays: true,
        capture: async () => capture({ nodes: tree(200) }),
        scroll: async () => ({}),
      }),
    (error: unknown) =>
      error instanceof AppError && error.details?.passes === DEFAULT_SCROLL_UNTIL_PASSES,
  );
});

/**
 * The defect this pins: coercing an unreadable capture to an empty tree makes the edge analyzer
 * report "no room below", so a failed read used to be reported as end-of-content. Each case counts
 * gestures, so the refusal is proven to land before matching, edge analysis or scrolling.
 */
test('an unreadable capture is refused rather than read as end-of-content', async () => {
  for (const frame of [capture({}), capture({ nodes: [] })]) {
    let scrolls = 0;
    await assert.rejects(
      () => run({ captures: [frame], onScroll: () => (scrolls += 1) }),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.details?.reason, 'scroll_until_capture_unreadable');
        assert.equal(error.details?.captureRefusal, 'no-capture');
        return true;
      },
    );
    assert.equal(scrolls, 0);
  }
});

/**
 * A tree the backend calls sparse is one whose selectors are not trustworthy, so it cannot answer
 * the question either way. It carries content below the fold, so an edge verdict would be wrong too.
 */
test('a sparse capture is refused before matching, edge analysis or scrolling', async () => {
  let scrolls = 0;
  await assert.rejects(
    () =>
      run({
        captures: [capture({ nodes: tree(2400), quality: SPARSE })],
        onScroll: () => (scrolls += 1),
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.reason, 'scroll_until_capture_unreadable');
      assert.equal(error.details?.captureRefusal, 'sparse-tree');
      assert.match(String(error.message), /AX bridge unavailable/);
      return true;
    },
  );
  assert.equal(scrolls, 0);
});

test('the legacy iOS application-root-only shape is refused', async () => {
  await assert.rejects(
    () =>
      run({
        captures: [
          capture({
            backend: 'xctest',
            nodes: [{ index: 0, ref: 'e1', type: 'Application', rect: VIEWPORT } as SnapshotNode],
          }),
        ],
      }),
    (error: unknown) =>
      error instanceof AppError && error.details?.captureRefusal === 'sparse-tree',
  );
});

/**
 * A tree the backend vouches for is readable, and so is one whose tail was truncated: truncation
 * drops content, it does not make the capture untrustworthy.
 */
test('a populated capture is not refused, healthy or recovered', async () => {
  for (const state of ['healthy', 'recovered'] as const) {
    const result = await run({
      captures: [capture({ nodes: tree(200), quality: { state, backend: 'tree' } })],
    });
    assert.equal(result.passes, 0);
  }
});

test('the success message distinguishes an already visible target from a scrolled one', () => {
  assert.equal(
    formatScrollUntilMessage('down', 'id=email', 0),
    'id=email was already visible; no down scroll needed',
  );
  assert.equal(
    formatScrollUntilMessage('down', 'id=email', 1),
    'Scrolled down 1 pass until id=email was visible',
  );
  assert.equal(
    formatScrollUntilMessage('down', 'id=email', 3),
    'Scrolled down 3 passes until id=email was visible',
  );
});

test('only a default pass over an uncovered measured list is offered for sizing', () => {
  const containerRect = { x: 0, y: 100, width: 400, height: 640 };
  const bar = { x: 0, y: 680, width: 400, height: 60 };
  assert.deepEqual(defaultListPass({}, { containerRect }), { listPassRect: containerRect });
  assert.deepEqual(defaultListPass({}, { containerRect, startOccluders: [bar] }), {});
  assert.deepEqual(defaultListPass({}, undefined), {});
  for (const explicit of [{ amount: 0.5 }, { pixels: 300 }, { durationMs: 16 }]) {
    assert.deepEqual(defaultListPass(explicit, { containerRect }), {});
  }
});

/** The list scaffold of `tree`, reporting the hidden content that proves it scrolls vertically. */
function verticalList(nodes: SnapshotNode[]): SnapshotNode[] {
  return nodes.map((node) =>
    node.type === 'ScrollView' ? { ...node, hiddenContentBelow: true } : node,
  );
}

function keyboardCapture(nodes: SnapshotNode[]) {
  return capture({
    producer: 'simulator-ax-bridge',
    nodes,
    keyboard: {
      kind: 'derived',
      derivation: 'docked-tree',
      treeBound: true,
      frame: { x: 0, y: 546, width: 400, height: 254 },
    },
  });
}

test('a match behind the captured keyboard band keeps the search going', async () => {
  const result = await run({
    captures: [keyboardCapture(verticalList(tree(550))), keyboardCapture(verticalList(tree(250)))],
  });
  assert.equal(result.passes, 1);
  assert.equal(
    (await run({ captures: [keyboardCapture(verticalList(twinTree(630, 250)))] })).passes,
    0,
  );
});

test('a stalled search reports the keyboard only if it still covers the target', async () => {
  await assert.rejects(
    run({ captures: [keyboardCapture(verticalList(tree(550)))] }),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'tap_keyboard_occludes_target' &&
      error.details.hint === 'End editing to hide the keyboard, then retry scroll --until.' &&
      error.details.passes === 3,
  );
  await assert.rejects(
    run({
      captures: [
        keyboardCapture(verticalList(tree(550))),
        keyboardCapture(verticalList(tree(550, 'Other'))),
      ],
    }),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'scroll_until_edge_reached',
  );
});

test('a keyboard band measured by any iOS producer keeps the search going', async () => {
  const measured = (y: number) =>
    capture({
      nodes: verticalList(tree(y)),
      keyboard: { kind: 'visible', frame: { x: 0, y: 546, width: 400, height: 254 } },
    });
  assert.equal((await run({ captures: [measured(600), measured(250)] })).passes, 1);
});

test('a match without a frame is measured through its visibility anchor', async () => {
  const anchored = (y: number, hittable: boolean) =>
    keyboardCapture(
      verticalList(
        scrollable(row(2, y, 'Row'), {
          index: 3,
          parentIndex: 2,
          type: 'StaticText',
          label: 'Email',
          hittable,
        } as SnapshotNode),
      ),
    );
  for (const hittable of [false, true]) {
    const captures = [anchored(600, hittable), anchored(250, hittable)];
    assert.equal((await run({ captures })).passes, 1);
  }
});

test('a pass limit with the match still covered reports the keyboard and allows more passes', async () => {
  const captures = [550, 548].map((y) => keyboardCapture(verticalList(tree(y))));
  await assert.rejects(run({ captures, passLimit: 1 }), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.reason, 'tap_keyboard_occludes_target');
    assert.equal(error.details?.passes, 1);
    assert.match(String(error.details?.hint), /retry scroll --until/);
    assert.match(String(error.details?.hint), /--max-passes/);
    return true;
  });
});

test('a fixed control behind the keyboard beside a list ends the search without a swipe', async () => {
  const fixed = { ...row(3, 740, 'Settings'), type: 'Button', parentIndex: 0 };
  const result = await run({
    selector: 'label=Settings',
    captures: [keyboardCapture(verticalList(scrollable(row(2, 200), fixed)))],
    onScroll: () => assert.fail('the list must stay in place'),
  });
  assert.equal(result.passes, 0);
});

test('a scroll container needs vertical evidence before a covered match keeps the search going', async () => {
  const carousel = { ...row(3, 560, 'Carousel'), type: 'ScrollView', parentIndex: 1 };
  const item = { ...row(4, 560), parentIndex: 3 };
  const uncovered = keyboardCapture(verticalList(tree(250)));
  const alone = scrollable(
    { ...carousel, index: 2, parentIndex: 0 },
    { ...item, index: 3, parentIndex: 2 },
  );
  assert.equal((await run({ captures: [keyboardCapture(alone), uncovered] })).passes, 0);

  const nested = scrollable(row(2, 200, 'Row'), carousel, item).map((node) =>
    node.index === 1 ? { ...node, hiddenContentBelow: true } : node,
  );
  assert.equal((await run({ captures: [keyboardCapture(nested), uncovered] })).passes, 1);
});
