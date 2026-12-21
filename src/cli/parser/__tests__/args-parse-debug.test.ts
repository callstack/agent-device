import assert from 'node:assert/strict';
import { test } from 'vitest';
import { parseArgs } from '../args.ts';

test('parseArgs recognizes debug crashes command shape and scopes flags by action', () => {
  const parsed = parseArgs([
    'debug',
    'crashes',
    '--udid',
    'DEVICE-1',
    '--match',
    'JetsamEvent',
    '--limit',
    '5',
    '--out',
    './crashes',
  ]);

  assert.equal(parsed.command, 'debug');
  assert.deepEqual(parsed.positionals, ['crashes']);
  assert.equal(parsed.flags.udid, 'DEVICE-1');
  assert.equal(parsed.flags.match, 'JetsamEvent');
  assert.equal(parsed.flags.limit, 5);
  assert.equal(parsed.flags.out, './crashes');

  assert.throws(
    () => parseArgs(['debug', 'symbols', '--match', 'JetsamEvent']),
    /debug symbols does not read --match/,
  );
  assert.throws(
    () => parseArgs(['debug', 'crashes', '--artifact', 'crash.ips']),
    /debug crashes does not read --artifact/,
  );
});
