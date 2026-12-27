import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { CaptureSnapshotResult } from '@agent-device/contracts/client';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import { iosInteractiveKeyboardCaptureNodes } from '@agent-device/capture-kit/snapshot-chrome-fixtures';
import { withNoColor } from '@agent-device/test-kit';
import { snapshotCliOutput } from '../capture/output.ts';
import { serializeSnapshotResult } from './result-serialization.ts';
import { formatSnapshotText } from './snapshot.ts';

function xctestKeyboardCapture(keyboardEnterServed: boolean): CaptureSnapshotResult {
  return {
    nodes: iosInteractiveKeyboardCaptureNodes().map((node) => ({
      ...node,
      ref: `e${node.index + 1}`,
    })),
    keyboard: {
      kind: 'derived',
      derivation: 'docked-tree',
      frame: { x: 0, y: 546, width: 402, height: 328 },
      treeBound: true,
    },
    ...(keyboardEnterServed ? { keyboardEnterServed: true as const } : {}),
    identifiers: {},
  };
}

function formatResult(result: CaptureSnapshotResult, options: { raw?: boolean } = {}): string {
  return withNoColor(() => formatSnapshotText(serializeSnapshotResult(result), options));
}

test('formatSnapshotText folds the iOS keyboard into one notice where keyboard enter is served', () => {
  const text = formatResult(xctestKeyboardCapture(true));

  assert.doesNotMatch(text, /\[key\]/);
  assert.doesNotMatch(text, /"Next keyboard"|"Dictate"|"inputView"|"SystemInputAssistantView"/);
  assert.equal(text.match(/^ *@e\d+ \[keyboard\]$/gm)?.length, 1);
  assert.match(
    text,
    /^Collapsed 49 iOS keyboard nodes \(keyboard covers y 546-874\); keyboard enter sends Return\. Snapshot JSON lists every keyboard key\.$/m,
  );
  assert.match(text, /^ {4}@e11 \[text-field\] "kit" \[editable\]$/m);
  // The QuickType scroll wrapper under a removed assistant host keeps its place beside the
  // keyboard instead of nesting under the last tab button.
  assert.match(text, /^ {2}@e36 \[scroll-area\]/m);
});

test('formatSnapshotText keeps every iOS keyboard key where keyboard enter is not served', () => {
  const text = formatResult(xctestKeyboardCapture(false));

  assert.doesNotMatch(text, /Collapsed \d+ iOS keyboard/);
  assert.match(text, /\[key\] "return"|\[button\] "return"/);
});

// A cloud WebDriver iOS response as the Appium source adapter and the iOS presenter build it: no
// `backend`, no keyboard band frame, and Return reported as a plain button under the key plane.
// Those sessions do not serve keyboard enter, so the Return line is the only way to submit.
const WEBDRIVER_IOS_KEYBOARD_NODES: SnapshotNode[] = [
  {
    index: 0,
    type: 'XCUIElementTypeApplication',
    label: 'Example',
    identifier: 'Example',
    rect: { x: 0, y: 0, width: 390, height: 844 },
    enabled: true,
    depth: 0,
    keyboardOwned: false,
    ref: 'e1',
  },
  {
    index: 1,
    parentIndex: 0,
    type: 'XCUIElementTypeTextField',
    label: 'Search',
    value: 'kit',
    identifier: 'Search',
    rect: { x: 20, y: 100, width: 350, height: 44 },
    enabled: true,
    depth: 1,
    keyboardOwned: false,
    ref: 'e2',
  },
  {
    index: 2,
    parentIndex: 0,
    type: 'XCUIElementTypeKeyboard',
    rect: { x: 0, y: 580, width: 390, height: 264 },
    depth: 1,
    keyboardOwned: true,
    ref: 'e3',
  },
  {
    index: 3,
    parentIndex: 2,
    type: 'XCUIElementTypeKey',
    label: 'q',
    identifier: 'q',
    rect: { x: 3, y: 590, width: 35, height: 42 },
    enabled: true,
    depth: 2,
    keyboardOwned: true,
    ref: 'e4',
  },
  {
    index: 4,
    parentIndex: 2,
    type: 'XCUIElementTypeKey',
    label: 'w',
    identifier: 'w',
    rect: { x: 42, y: 590, width: 35, height: 42 },
    enabled: true,
    depth: 2,
    keyboardOwned: true,
    ref: 'e5',
  },
  {
    index: 5,
    parentIndex: 2,
    type: 'XCUIElementTypeButton',
    label: 'search',
    identifier: 'search',
    rect: { x: 290, y: 780, width: 96, height: 42 },
    enabled: true,
    depth: 2,
    keyboardOwned: true,
    ref: 'e6',
  },
];

test('formatSnapshotText keeps the Return key of a WebDriver iOS keyboard', () => {
  const text = formatResult({
    nodes: WEBDRIVER_IOS_KEYBOARD_NODES,
    keyboard: { kind: 'tree-rejected', derivation: 'docked-tree' },
    identifiers: {},
  });

  assert.doesNotMatch(text, /Collapsed \d+ iOS keyboard/);
  assert.match(text, /^ {4}@e6 \[button\] "search"$/m);
  assert.match(text, /^ {4}@e4 \[key\] "q"$/m);
});

test('formatSnapshotText keeps every iOS keyboard node in raw output', () => {
  const result = xctestKeyboardCapture(true);
  const text = formatResult(result, { raw: true });

  assert.doesNotMatch(text, /Collapsed \d+ iOS keyboard/);
  assert.deepEqual(
    text.trimEnd().split('\n').slice(1),
    result.nodes.map((node) => JSON.stringify(node)),
  );
});

test('snapshot --json omits the keyboard enter fact the text collapse reads', async () => {
  const output = await snapshotCliOutput({ result: xctestKeyboardCapture(true) });

  assert.equal((output.data as Record<string, unknown>).keyboardEnterServed, true);
  assert.equal(Object.hasOwn(output.jsonData as object, 'keyboardEnterServed'), false);
  assert.match(output.text ?? '', /Collapsed 49 iOS keyboard nodes/);
});
