import assert from 'node:assert/strict';
import { test } from 'vitest';
import { deriveSelectorCapturePolicy } from './selector-capture-policy.ts';

test('selector capture policy keeps rect reads separate from focus reads', () => {
  assert.deepEqual(deriveSelectorCapturePolicy('visible'), {
    includeRects: true,
    interactiveOnly: false,
  });
  assert.deepEqual(deriveSelectorCapturePolicy('hidden'), {
    includeRects: true,
    interactiveOnly: false,
  });
});

test('selector capture policy reads full snapshots for focus and default reads', () => {
  assert.deepEqual(deriveSelectorCapturePolicy('focused'), {
    includeRects: false,
    interactiveOnly: false,
  });
  assert.deepEqual(deriveSelectorCapturePolicy(), {
    includeRects: false,
    interactiveOnly: false,
  });
});
