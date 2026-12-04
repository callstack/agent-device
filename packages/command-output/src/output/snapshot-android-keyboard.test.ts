import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { CaptureSnapshotResult } from '@agent-device/contracts/client';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { withNoColor } from '@agent-device/test-kit';
import { snapshotCliOutput } from '../capture/output.ts';
import { serializeSnapshotResult } from './result-serialization.ts';
import { formatSnapshotText } from './snapshot.ts';

// An interactive Android capture with the keyboard up, shaped as the helper builder publishes it:
// the status bar, the input method window (every node keyboard-owned), then the app window.
const NODES: SnapshotNode[] = [
  {
    index: 0,
    type: 'android.widget.TextView',
    label: '10:08',
    bundleId: 'com.android.systemui',
    systemBar: 'status',
    rect: { x: 0, y: 0, width: 100, height: 60 },
    depth: 0,
    ref: 'e1',
  },
  {
    index: 1,
    type: 'android.widget.FrameLayout',
    label: 'q',
    identifier: 'com.google.android.inputmethod.latin:id/key_pos_0_0',
    bundleId: 'com.google.android.inputmethod.latin',
    keyboardOwned: true,
    inputMethodWindow: true,
    rect: { x: 0, y: 1600, width: 108, height: 150 },
    hittable: true,
    depth: 0,
    ref: 'e2',
  },
  {
    index: 2,
    parentIndex: 1,
    type: 'android.widget.TextView',
    label: '1',
    bundleId: 'com.google.android.inputmethod.latin',
    keyboardOwned: true,
    inputMethodWindow: true,
    rect: { x: 60, y: 1610, width: 30, height: 40 },
    depth: 1,
    ref: 'e3',
  },
  {
    index: 3,
    type: 'android.widget.FrameLayout',
    label: 'Search',
    identifier: 'com.google.android.inputmethod.latin:id/key_pos_ime_action',
    bundleId: 'com.google.android.inputmethod.latin',
    keyboardOwned: true,
    inputMethodWindow: true,
    rect: { x: 900, y: 2150, width: 180, height: 150 },
    hittable: true,
    depth: 0,
    ref: 'e4',
  },
  {
    index: 4,
    type: 'android.widget.ImageView',
    label: 'Back',
    identifier: 'android:id/input_method_nav_back',
    bundleId: 'com.google.android.inputmethod.latin',
    keyboardOwned: true,
    inputMethodWindow: true,
    rect: { x: 0, y: 2300, width: 100, height: 100 },
    hittable: true,
    depth: 0,
    ref: 'e5',
  },
  {
    index: 5,
    type: 'android.widget.EditText',
    label: 'Search settings',
    bundleId: 'com.google.android.settings.intelligence',
    rect: { x: 150, y: 150, width: 800, height: 120 },
    hittable: true,
    focused: true,
    depth: 0,
    ref: 'e6',
  },
];

function androidKeyboardCapture(
  served: { enter?: boolean; dismiss?: boolean } = { enter: true, dismiss: true },
): CaptureSnapshotResult {
  return {
    nodes: NODES,
    keyboard: {
      kind: 'visible',
      frame: { x: 0, y: 1517, width: 1080, height: 883 },
      treeBound: true,
    },
    ...(served.enter ? { keyboardEnterServed: true as const } : {}),
    ...(served.dismiss ? { keyboardDismissServed: true as const } : {}),
    identifiers: {},
  };
}

function formatResult(result: CaptureSnapshotResult, options: { raw?: boolean } = {}): string {
  return withNoColor(() => formatSnapshotText(serializeSnapshotResult(result), options));
}

test('formatSnapshotText folds the Android input method window into one notice where enter and dismiss are served', () => {
  const text = formatResult(androidKeyboardCapture());

  assert.match(
    text,
    /^Collapsed 4 Android keyboard nodes \(keyboard covers y 1517-2400\); keyboard enter sends Return and keyboard dismiss hides the keyboard\. Snapshot JSON lists every keyboard key\.$/m,
  );
  assert.doesNotMatch(text, /@e[2-5] /);
  assert.match(text, /^@e1 \[text\] "10:08"$/m);
  assert.match(text, /^@e6 \[text-field\] "Search settings" \[focused\]/m);
});

test('formatSnapshotText keeps every Android keyboard key where keyboard dismiss is not served', () => {
  const text = formatResult(androidKeyboardCapture({ enter: true }));

  assert.doesNotMatch(text, /Collapsed \d+ Android keyboard/);
  assert.match(text, /^@e4 \[group\] "Search"$/m);
});

test('formatSnapshotText keeps every Android keyboard key where keyboard enter is not served', () => {
  const text = formatResult(androidKeyboardCapture({ dismiss: true }));

  assert.doesNotMatch(text, /Collapsed \d+ Android keyboard/);
  assert.match(text, /^@e4 \[group\] "Search"$/m);
});

test('formatSnapshotText keeps every Android keyboard node in raw output', () => {
  const result = androidKeyboardCapture();
  const text = formatResult(result, { raw: true });

  assert.doesNotMatch(text, /Collapsed \d+ Android keyboard/);
  assert.deepEqual(
    text.trimEnd().split('\n').slice(1),
    result.nodes.map((node) => JSON.stringify(node)),
  );
});

test('snapshot --json omits both keyboard route facts the text collapse reads', async () => {
  const output = await snapshotCliOutput({ result: androidKeyboardCapture() });

  assert.equal((output.data as Record<string, unknown>).keyboardDismissServed, true);
  assert.equal(Object.hasOwn(output.jsonData as object, 'keyboardEnterServed'), false);
  assert.equal(Object.hasOwn(output.jsonData as object, 'keyboardDismissServed'), false);
  assert.equal((output.jsonData as { nodes: unknown[] }).nodes.length, NODES.length);
  assert.match(output.text ?? '', /Collapsed 4 Android keyboard nodes/);
});

test('formatSnapshotText keeps a keyboard-owned node outside the input method window', () => {
  // keyboardOwned also marks app controls the keyboard hosts; only inputMethodWindow nodes fold.
  const hostedControl: SnapshotNode = {
    index: 0,
    type: 'XCUIElementTypeButton',
    label: 'Done',
    keyboardOwned: true,
    rect: { x: 300, y: 540, width: 80, height: 40 },
    hittable: true,
    depth: 0,
    ref: 'e1',
  };
  const text = formatResult({ ...androidKeyboardCapture(), nodes: [hostedControl] });

  assert.doesNotMatch(text, /Collapsed \d+ Android keyboard/);
  assert.match(text, /^@e1 \[button\] "Done"$/m);
});
