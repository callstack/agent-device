import { test } from 'vitest';
import assert from 'node:assert/strict';
import { parseArgs } from '../args.ts';
import { AppError } from '@agent-device/kernel/errors';

const UDID = '1B517349-AB15-4B98-B0B9-7E328FB06475';

test('one argv token of known flags splits into separate flags', () => {
  const parsed = parseArgs(['snapshot', '-i', `--platform ios --udid ${UDID}`], {
    strictFlags: true,
  });
  assert.equal(parsed.command, 'snapshot');
  assert.deepEqual(parsed.positionals, []);
  assert.equal(parsed.flags.platform, 'ios');
  assert.equal(parsed.flags.udid, UDID);
  assert.equal(parsed.flags.snapshotInteractiveOnly, true);
});

test('a joined flag token keeps positionals after it in place', () => {
  const parsed = parseArgs(['open', `--platform ios --udid ${UDID}`, 'com.example.app'], {
    strictFlags: true,
  });
  assert.equal(parsed.command, 'open');
  assert.deepEqual(parsed.positionals, ['com.example.app']);
  assert.equal(parsed.flags.udid, UDID);
});

test('a joined token with an unknown piece names the whitespace cause', () => {
  assertWhitespaceError(['snapshot', `--platform ios --nope ${UDID}`]);
});

test('a joined token with a bare word that no flag consumes is not split', () => {
  assertWhitespaceError(['snapshot', '--platform ios extra']);
});

test('a joined token with an invalid flag value is not split', () => {
  assertWhitespaceError(['snapshot', '--platform symbian']);
});

function assertWhitespaceError(argv: string[]): void {
  assert.throws(
    () => parseArgs(argv, { strictFlags: true }),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.message.includes('contains spaces') &&
      error.message.includes('zsh does not split'),
  );
}
