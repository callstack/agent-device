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

test.each(['textbox', 'searchbox', 'combobox', 'spinbutton'])(
  'a %s reads as its content, and as its label while it is empty',
  (type) => {
    assert.equal(extractReadableText({ type, label: 'City', value: 'Paris' }), 'Paris');
    assert.equal(extractReadableText({ type, label: 'City' }), 'City');
  },
);

test.each(['button', 'slider', 'option', 'ComboBox', 'AXComboBox'])(
  'a %s still reads as its label',
  (type) => {
    assert.equal(extractReadableText({ type, label: 'Volume', value: '4' }), 'Volume');
  },
);
