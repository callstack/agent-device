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
    'DemoApp',
    '--include-jetsam',
    '--since',
    '2026-12-20T00:00:00Z',
    '--limit',
    '5',
    '--out',
    './crashes',
  ]);

  assert.equal(parsed.command, 'debug');
  assert.deepEqual(parsed.positionals, ['crashes']);
  assert.equal(parsed.flags.udid, 'DEVICE-1');
  assert.equal(parsed.flags.match, 'DemoApp');
  assert.equal(parsed.flags.includeJetsam, true);
  assert.equal(parsed.flags.since, '2026-12-20T00:00:00Z');
  assert.equal(parsed.flags.limit, 5);
  assert.equal(parsed.flags.out, './crashes');

  assert.throws(
    () => parseArgs(['debug', 'symbols', '--include-jetsam']),
    /debug symbols does not read --include-jetsam/,
  );
  assert.throws(
    () => parseArgs(['debug', 'crashes', '--artifact', 'crash.ips']),
    /debug crashes does not read --artifact/,
  );
});
