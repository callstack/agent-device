import { test } from 'vitest';
import assert from 'node:assert/strict';
import { iosInteractiveKeyboardCaptureNodes } from '@agent-device/capture-kit/snapshot-chrome-fixtures';
import { formatSnapshotText } from './snapshot.ts';
import { withNoColor } from '@agent-device/test-kit';

function keyboardCaptureData(): Record<string, unknown> {
  return {
    nodes: iosInteractiveKeyboardCaptureNodes().map((node) => ({
      ...node,
      ref: `e${node.index + 1}`,
    })),
    truncated: false,
    backend: 'xctest',
    keyboard: {
      kind: 'derived',
      derivation: 'docked-tree',
      frame: { x: 0, y: 546, width: 402, height: 328 },
      treeBound: true,
    },
  };
}

test('formatSnapshotText collapses the iOS keyboard into its [keyboard] line', () => {
  const text = withNoColor(() => formatSnapshotText(keyboardCaptureData()));

  assert.doesNotMatch(text, /\[key\]/);
  assert.doesNotMatch(text, /"Next keyboard"|"Dictate"|"inputView"|"SystemInputAssistantView"/);
  assert.equal(text.match(/^ *@e\d+ \[keyboard\]$/gm)?.length, 1);
  assert.match(
    text,
    /^Collapsed \d+ iOS keyboard nodes into the \[keyboard\] line \(keyboard covers y 546-874\); keyboard enter sends Return\. Use --raw or --json for every key\.$/m,
  );
  assert.match(text, /^ {4}@e11 \[text-field\] "kit" \[editable\]$/m);
  // The QuickType scroll wrapper under a removed assistant host keeps its place beside the
  // keyboard instead of nesting under the last tab button.
  assert.match(text, /^ {2}@e36 \[scroll-area\]/m);
});

test('formatSnapshotText keeps every iOS keyboard node in raw output', () => {
  const data = keyboardCaptureData();
  const text = withNoColor(() => formatSnapshotText(data, { raw: true }));

  assert.doesNotMatch(text, /Collapsed \d+ iOS keyboard/);
  assert.equal(text.trimEnd().split('\n').length - 1, (data.nodes as unknown[]).length);
});
