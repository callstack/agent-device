import assert from 'node:assert/strict';
import { test } from 'vitest';
import { extractReadableText } from './snapshot-text.ts';

test('extractReadableText ignores generic implementation identifiers as fallback text', () => {
  assert.equal(
    extractReadableText({
      type: 'android.widget.TextView',
      identifier: 'com.example:id/content_frame',
    }),
    '',
  );
  assert.equal(
    extractReadableText({
      type: 'AXStaticText',
      identifier: '_NS:248',
    }),
    '',
  );
});

test('extractReadableText skips a value that a page reports as a number', () => {
  const node = { type: 'textarea', label: 'Home city', value: 1 as unknown as string };
  assert.equal(extractReadableText(node), 'Home city');
});
