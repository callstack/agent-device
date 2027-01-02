import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { SessionAction } from '@agent-device/contracts/session';
import { AppError } from '@agent-device/kernel/errors';
import { parseReplayScriptDetailed } from '../script.ts';
import { formatDivergenceActionLabel } from '../script-utils.ts';

test('an unclosed double quote is rejected with the line number and command only', () => {
  assert.throws(
    () => parseReplayScriptDetailed('click @e1\n\nfill id=pin "136849'),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message === 'Invalid replay script line 3 (fill): unclosed double quote.',
  );
});

test('formatDivergenceActionLabel categorically drops fill/type text but keeps the target', () => {
  const mk = (command: string, positionals: string[]): SessionAction => ({
    ts: 0,
    command,
    positionals,
    flags: {},
  });
  const secret = 'hunter2-secret';
  // fill selector text (selector token is script-quoted, text dropped)
  assert.equal(
    formatDivergenceActionLabel(mk('fill', ['label="Email"', secret])),
    String.raw`fill "label=\"Email\"" <text>`,
  );
  // fill @ref text
  assert.equal(formatDivergenceActionLabel(mk('fill', ['@e5', secret])), 'fill @e5 <text>');
  // fill point text
  assert.equal(formatDivergenceActionLabel(mk('fill', ['10', '20', secret])), 'fill 10 20 <text>');
  // type text (no target)
  assert.equal(formatDivergenceActionLabel(mk('type', [secret])), 'type <text>');
  // none of these leak the secret
  for (const label of [
    formatDivergenceActionLabel(mk('fill', ['label="Email"', secret])),
    formatDivergenceActionLabel(mk('fill', ['@e5', secret])),
    formatDivergenceActionLabel(mk('type', [secret, 'more', secret])),
  ]) {
    assert.equal(label.includes(secret), false);
  }
  // non-typing commands are unchanged (full summary, script-quoted).
  assert.equal(
    formatDivergenceActionLabel(mk('click', ['label="Save"'])),
    String.raw`click "label=\"Save\""`,
  );
});

test('formatDivergenceActionLabel replaces the text of find fill with the marker', () => {
  const label = (...positionals: string[]) =>
    formatDivergenceActionLabel({ command: 'find', positionals });
  assert.equal(label('text', 'Sign In', 'fill', 'hunter2'), 'find "text" "Sign In" "fill" <text>');
  assert.equal(label('text', 'Sign In', 'click'), 'find "text" "Sign In" "click"');
});
