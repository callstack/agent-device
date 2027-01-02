import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from './png.ts';
import { annotateScreenshotWithRefs, buildScreenshotOverlayRefs } from './screenshot-overlay.ts';
import { makeSnapshotState } from './snapshot-state.fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

function writeSolidPng(filePath: string, width: number, height: number): void {
  const png = new PNG({ width, height });
  for (let index = 0; index < png.data.length; index += 4) {
    png.data[index] = 255;
    png.data[index + 1] = 255;
    png.data[index + 2] = 255;
    png.data[index + 3] = 255;
  }
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

test('buildScreenshotOverlayRefs reuses existing eN refs and promotes labeled children to hittable ancestors', () => {
  const snapshot = makeSnapshotState([
    {
      index: 0,
      type: 'XCUIElementTypeButton',
      hittable: true,
      rect: { x: 0, y: 0, width: 40, height: 20 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'XCUIElementTypeStaticText',
      label: 'Continue',
      rect: { x: 2, y: 2, width: 30, height: 12 },
    },
  ]);

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 200, 100);

  assert.equal(overlayRefs.length, 1);
  assert.equal(overlayRefs[0]?.ref, 'e1');
  assert.equal(overlayRefs[0]?.label, 'Continue');
});

test('buildScreenshotOverlayRefs promotes labeled children to actionable ancestors before hittable roots', () => {
  const snapshot = makeSnapshotState([
    {
      index: 0,
      type: 'XCUIElementTypeApplication',
      label: 'Settings',
      hittable: true,
      rect: { x: 0, y: 0, width: 100, height: 200 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'XCUIElementTypeButton',
      label: 'General',
      rect: { x: 10, y: 20, width: 80, height: 30 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'XCUIElementTypeStaticText',
      label: 'General',
      rect: { x: 14, y: 26, width: 40, height: 12 },
    },
  ]);

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 200, 400);

  assert.deepEqual(overlayRefs, [
    {
      ref: 'e2',
      label: 'General',
      rect: { x: 10, y: 20, width: 80, height: 30 },
      overlayRect: { x: 20, y: 40, width: 160, height: 60 },
      center: { x: 100, y: 70 },
    },
  ]);
});

test('buildScreenshotOverlayRefs includes non-hittable iOS cell rows', () => {
  const snapshot = makeSnapshotState([
    {
      index: 0,
      type: 'XCUIElementTypeApplication',
      label: 'New Expensify Dev',
      hittable: true,
      rect: { x: 0, y: 0, width: 402, height: 874 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'XCUIElementTypeScrollView',
      label: 'Recent chats',
      rect: { x: 8, y: 212, width: 386, height: 600 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'Cell',
      label: 'Receipt missing details, Receipt scanning failed. Enter details manually.',
      hittable: false,
      rect: { x: 8, y: 367, width: 386, height: 64 },
    },
  ]);

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 804, 1748);

  assert.deepEqual(overlayRefs, [
    {
      ref: 'e3',
      label: 'Receipt missing details, Receipt scanning failed. Enter details manually.',
      rect: { x: 8, y: 367, width: 386, height: 64 },
      overlayRect: { x: 16, y: 734, width: 772, height: 128 },
      center: { x: 402, y: 798 },
    },
  ]);
});

test('buildScreenshotOverlayRefs suppresses contained duplicates with the same label, keeping the smaller rect', () => {
  const snapshot = makeSnapshotState([
    {
      index: 0,
      type: 'XCUIElementTypeButton',
      label: 'Continue',
      hittable: true,
      rect: { x: 0, y: 0, width: 80, height: 40 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'XCUIElementTypeButton',
      label: 'Continue',
      hittable: true,
      rect: { x: 10, y: 10, width: 30, height: 16 },
    },
  ]);

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 200, 100);

  assert.deepEqual(
    overlayRefs.map((overlayRef) => overlayRef.ref),
    ['e2'],
  );
});

test('buildScreenshotOverlayRefs projects against the viewport instead of snapshot outliers', () => {
  const snapshot = makeSnapshotState([
    {
      index: 0,
      type: 'XCUIElementTypeApplication',
      label: 'Settings',
      rect: { x: 0, y: 0, width: 100, height: 200 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'XCUIElementTypeImage',
      rect: { x: -30, y: 150, width: 160, height: 40 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'XCUIElementTypeButton',
      label: 'Continue',
      rect: { x: 10, y: 20, width: 80, height: 30 },
    },
  ]);

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 200, 400);

  assert.deepEqual(overlayRefs[0]?.overlayRect, {
    x: 20,
    y: 40,
    width: 160,
    height: 60,
  });
  assert.deepEqual(overlayRefs[0]?.center, {
    x: 100,
    y: 70,
  });
});

test('buildScreenshotOverlayRefs skips generic actionable container labels when specific children exist', () => {
  const snapshot = makeSnapshotState([
    {
      index: 0,
      type: 'XCUIElementTypeApplication',
      rect: { x: 0, y: 0, width: 100, height: 200 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'XCUIElementTypeToolbar',
      label: 'Toolbar',
      rect: { x: 0, y: 150, width: 100, height: 30 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'XCUIElementTypeSearchField',
      label: 'Search',
      rect: { x: 8, y: 154, width: 70, height: 20 },
    },
  ]);

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 200, 400);

  assert.deepEqual(
    overlayRefs.map((overlayRef) => overlayRef.label),
    ['Search'],
  );
});

test('buildScreenshotOverlayRefs prefers descendant text over generic android resource ids', () => {
  const snapshot = makeSnapshotState([
    {
      index: 0,
      type: 'android.widget.FrameLayout',
      rect: { x: 0, y: 0, width: 100, height: 200 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'android.widget.Button',
      identifier: 'com.android.settings:id/dashboard_tile',
      hittable: true,
      rect: { x: 0, y: 20, width: 100, height: 24 },
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'android.widget.ImageView',
      identifier: 'android:id/icon',
      rect: { x: 4, y: 24, width: 10, height: 10 },
    },
    {
      index: 3,
      parentIndex: 1,
      type: 'android.widget.TextView',
      label: 'Network & internet',
      rect: { x: 20, y: 24, width: 40, height: 10 },
    },
  ]);

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 200, 400);

  assert.deepEqual(overlayRefs, [
    {
      ref: 'e2',
      label: 'Network & internet',
      rect: { x: 0, y: 20, width: 100, height: 24 },
      overlayRect: { x: 0, y: 40, width: 200, height: 48 },
      center: { x: 100, y: 64 },
    },
  ]);
});

test('simulator overlays preserve the screen coordinates of a placed window', () => {
  // CoordinateSpaceTests.testNormalizedTranslatesOnlyAPlacedWindowsSubtree publishes these frames.
  const snapshot = makeSnapshotState([
    { index: 0, type: 'Application', rect: { x: 224, y: 207, width: 386, height: 682 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Add',
      hittable: true,
      rect: { x: 559, y: 221, width: 37, height: 36 },
    },
  ]);

  const refs = buildScreenshotOverlayRefs(snapshot, 1668, 2420, {
    display: { width: 834, height: 1210 },
  });
  assert.deepEqual(refs.find((ref) => ref.label === 'Add')?.overlayRect, {
    x: 1118,
    y: 442,
    width: 74,
    height: 72,
  });
});

test('buildScreenshotOverlayRefs keeps Android pixel rects aligned with screenshots', () => {
  const snapshot = makeSnapshotState(
    [
      {
        index: 0,
        type: 'android.widget.ScrollView',
        rect: { x: 0, y: 0, width: 1344, height: 2920 },
      },
      {
        index: 1,
        parentIndex: 0,
        type: 'android.widget.LinearLayout',
        hittable: true,
        rect: { x: 0, y: 2697, width: 1344, height: 223 },
      },
      {
        index: 2,
        parentIndex: 1,
        type: 'android.widget.TextView',
        label: 'Storage',
        rect: { x: 240, y: 2745, width: 205, height: 81 },
      },
    ],
    { backend: 'android' },
  );

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 1344, 2992);

  assert.deepEqual(overlayRefs, [
    {
      ref: 'e2',
      label: 'Storage',
      rect: { x: 0, y: 2697, width: 1344, height: 223 },
      overlayRect: { x: 0, y: 2697, width: 1344, height: 223 },
      center: { x: 672, y: 2809 },
    },
  ]);
});

test('buildScreenshotOverlayRefs includes unlabeled Android bottom tab controls', () => {
  const snapshot = makeSnapshotState(
    [
      {
        index: 0,
        type: 'android.widget.FrameLayout',
        rect: { x: 0, y: 0, width: 1344, height: 2992 },
      },
      {
        index: 1,
        parentIndex: 0,
        type: 'android.widget.ScrollView',
        hittable: true,
        rect: { x: 0, y: 159, width: 1344, height: 2593 },
      },
      {
        index: 2,
        parentIndex: 0,
        type: 'android.widget.TextView',
        label: 'Agent Device Tester',
        rect: { x: 54, y: 181, width: 770, height: 86 },
      },
      {
        index: 3,
        parentIndex: 0,
        type: 'android.view.ViewGroup',
        hittable: true,
        rect: { x: 72, y: 2724, width: 192, height: 132 },
      },
      {
        index: 4,
        parentIndex: 0,
        type: 'android.view.ViewGroup',
        hittable: true,
        rect: { x: 436, y: 2724, width: 192, height: 132 },
      },
      {
        index: 5,
        parentIndex: 0,
        type: 'android.view.ViewGroup',
        hittable: true,
        rect: { x: 800, y: 2724, width: 192, height: 132 },
      },
      {
        index: 6,
        parentIndex: 0,
        type: 'android.view.ViewGroup',
        hittable: true,
        rect: { x: 1164, y: 2724, width: 132, height: 132 },
      },
    ],
    { backend: 'android' },
  );

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 1344, 2992);

  assert.deepEqual(
    overlayRefs.map((overlayRef) => overlayRef.ref),
    ['e4', 'e5', 'e6', 'e7'],
  );
  assert.ok(
    overlayRefs.every((overlayRef) => !overlayRef.label),
    'unlabeled Android tab controls should still get visual refs',
  );
});

test('buildScreenshotOverlayRefs keeps nested unlabeled Android controls separate', () => {
  const snapshot = makeSnapshotState(
    [
      {
        index: 0,
        type: 'android.widget.FrameLayout',
        rect: { x: 0, y: 0, width: 1344, height: 2992 },
      },
      {
        index: 1,
        parentIndex: 0,
        type: 'android.view.ViewGroup',
        hittable: true,
        rect: { x: 80, y: 240, width: 400, height: 240 },
      },
      {
        index: 2,
        parentIndex: 1,
        type: 'android.view.ViewGroup',
        hittable: true,
        rect: { x: 120, y: 280, width: 160, height: 120 },
      },
    ],
    { backend: 'android' },
  );

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 1344, 2992);

  assert.deepEqual(
    overlayRefs.map((overlayRef) => overlayRef.ref),
    ['e2', 'e3'],
  );
  assert.ok(overlayRefs.every((overlayRef) => !overlayRef.label));
});

test('buildScreenshotOverlayRefs trims Android row spacing from unlabeled action containers', () => {
  const snapshot = makeSnapshotState(
    [
      {
        index: 0,
        type: 'android.widget.ScrollView',
        rect: { x: 0, y: 0, width: 1344, height: 2920 },
      },
      {
        index: 1,
        parentIndex: 0,
        type: 'android.widget.LinearLayout',
        hittable: true,
        rect: { x: 0, y: 447, width: 1344, height: 282 },
      },
      {
        index: 2,
        parentIndex: 1,
        type: 'android.widget.TextView',
        label: 'Google',
        rect: { x: 240, y: 495, width: 190, height: 81 },
      },
      {
        index: 3,
        parentIndex: 1,
        type: 'android.widget.TextView',
        label: 'Services & preferences',
        rect: { x: 240, y: 576, width: 425, height: 57 },
      },
    ],
    { backend: 'android' },
  );

  const overlayRefs = buildScreenshotOverlayRefs(snapshot, 1344, 2992);

  assert.deepEqual(overlayRefs, [
    {
      ref: 'e2',
      label: 'Google',
      rect: { x: 0, y: 447, width: 1344, height: 282 },
      overlayRect: { x: 0, y: 447, width: 1344, height: 234 },
      center: { x: 672, y: 564 },
    },
  ]);
});

test('annotateScreenshotWithRefs draws the overlay onto the saved PNG', async () => {
  const root = mkdtempForTestSync('agent-device-screenshot-overlay-');
  const screenshotPath = path.join(root, 'screen.png');
  writeSolidPng(screenshotPath, 100, 50);
  const snapshot = makeSnapshotState([
    {
      index: 0,
      type: 'XCUIElementTypeButton',
      label: 'Login',
      hittable: true,
      rect: { x: 10, y: 10, width: 20, height: 10 },
    },
  ]);

  const overlayRefs = await annotateScreenshotWithRefs({
    screenshotPath,
    snapshot,
  });

  assert.equal(overlayRefs.length, 1);
  const png = PNG.sync.read(fs.readFileSync(screenshotPath));
  const borderPixelIndex = (png.width * 10 + 10) * 4;
  assert.notDeepEqual(
    Array.from(png.data.slice(borderPixelIndex, borderPixelIndex + 4)),
    [255, 255, 255, 255],
  );
});

test('buildScreenshotOverlayRefs returns for a node that names itself as its parent', () => {
  const snapshot = makeSnapshotState([
    {
      index: 0,
      type: 'XCUIElementTypeButton',
      label: 'Save',
      hittable: true,
      rect: { x: 0, y: 0, width: 40, height: 20 },
    },
    {
      index: 1,
      parentIndex: 1,
      type: 'XCUIElementTypeStaticText',
      label: 'Detached',
      rect: { x: 2, y: 2, width: 30, height: 12 },
    },
  ]);

  assert.deepEqual(
    buildScreenshotOverlayRefs(snapshot, 200, 100).map((ref) => ref.label),
    ['Save'],
  );
});

test('buildScreenshotOverlayRefs reads each parent link a bounded number of times on a deep chain', () => {
  // Every labelled control is its own target and takes its best descendant label. Walking up from
  // every labelled node reads nodes^2 / 2 parent links (about 1.1e6 here); folding labels
  // bottom-up reads each link a constant number of times.
  const depth = 1_500;
  let parentReads = 0;
  const snapshot = makeSnapshotState(
    Array.from({ length: depth }, (_, index) => ({
      index,
      ...(index > 0 ? { parentIndex: index - 1 } : {}),
      type: 'XCUIElementTypeButton',
      label: `Control ${index}`,
      hittable: true,
      rect: { x: 0, y: 0, width: 200, height: 100 },
    })),
  );
  const countedNodes = snapshot.nodes.map(
    (node) =>
      new Proxy(node, {
        get(target, key, receiver) {
          if (key === 'parentIndex') parentReads += 1;
          return Reflect.get(target, key, receiver);
        },
      }),
  );

  const overlayRefs = buildScreenshotOverlayRefs({ ...snapshot, nodes: countedNodes }, 200, 100);

  // Each control's best descendant is its direct child: same score, earliest position.
  assert.deepEqual(
    overlayRefs.slice(0, 2).map((ref) => [ref.ref, ref.label]),
    [
      ['e1', 'Control 1'],
      ['e2', 'Control 2'],
    ],
  );
  assert.ok(parentReads < 20 * depth, `read ${parentReads} parent links for ${depth} nodes`);
});

test('Android menu text keeps separate row refs while blocked background controls stay out', () => {
  const snapshot = makeSnapshotState(
    [
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Search',
        interactionBlocked: 'covered',
        rect: { x: 0, y: 0, width: 80, height: 50 },
      },
      {
        index: 1,
        type: 'android.widget.ListView',
        hittable: true,
        rect: { x: 320, y: 56, width: 392, height: 192 },
      },
      ...['Screen saver', 'Settings'].map((label, i) => ({
        index: i + 2,
        parentIndex: 1,
        type: 'android.widget.TextView',
        label,
        rect: { x: 352, y: 82 + i * 96, width: 328, height: 43 },
      })),
    ],
    { backend: 'android' },
  );
  const refs = buildScreenshotOverlayRefs(snapshot, 720, 1600);
  assert.deepEqual(
    refs.map((r) => [r.ref, r.label]),
    [
      ['e3', 'Screen saver'],
      ['e4', 'Settings'],
    ],
  );
  assert.ok(refs[0]!.center.y < 152 && refs[1]!.center.y > 152);
});

test('Android passive list headings do not acquire a marker from a clickable sibling', () => {
  const snapshot = makeSnapshotState(
    [
      {
        index: 0,
        type: 'android.widget.ListView',
        hittable: false,
        rect: { x: 10, y: 100, width: 350, height: 300 },
      },
      {
        index: 1,
        parentIndex: 0,
        type: 'android.widget.TextView',
        label: 'Actions',
        hittable: false,
        rect: { x: 20, y: 110, width: 250, height: 60 },
      },
      {
        index: 2,
        parentIndex: 0,
        type: 'android.widget.Button',
        label: 'Edit',
        hittable: true,
        rect: { x: 20, y: 180, width: 250, height: 60 },
      },
    ],
    { backend: 'android' },
  );
  assert.deepEqual(
    buildScreenshotOverlayRefs(snapshot, 720, 1600).map((r) => r.label),
    ['Edit'],
  );
});

test('React Native warning dismissal cannot restore a covered marker', () => {
  const banner = {
    index: 0,
    type: 'Other',
    label: '!, Warning above it',
    hittable: true,
    rect: { x: 0, y: 794, width: 402, height: 52 },
  };
  const refs = (blocked: boolean) =>
    buildScreenshotOverlayRefs(
      makeSnapshotState([{ ...banner, interactionBlocked: blocked ? 'covered' : undefined }]),
      402,
      874,
    );
  assert.equal(refs(false).length, 1);
  assert.deepEqual(refs(true), []);
});
