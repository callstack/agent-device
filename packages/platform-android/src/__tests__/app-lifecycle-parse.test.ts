import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isAmStartError } from '../app-parsers.ts';

test('isAmStartError only matches an error line with a known launch failure', () => {
  assert.equal(isAmStartError('', 'Error: Activity not started'), true);
  assert.equal(isAmStartError('warning\nError: unable to resolve Intent', ''), true);
  assert.equal(
    isAmStartError(
      'Error type 3\nError: Activity class {com.example.app/.MainActivity} does not exist.',
      '',
    ),
    true,
  );
  assert.equal(isAmStartError('notice: Activity not started', ''), false);
  assert.equal(isAmStartError('notice: Activity class does not exist', ''), false);
  assert.equal(isAmStartError('Activity not started', ''), false);
});
