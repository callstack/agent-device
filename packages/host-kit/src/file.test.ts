import { expect, test } from 'vitest';
import { unixSocketPathFits } from './file.ts';

test('Unix socket paths reserve one byte for the terminator after UTF-8 encoding', () => {
  const maxBytes = process.platform === 'linux' ? 107 : 103;
  const path = '/雪' + 'a'.repeat(maxBytes - 4);
  expect(unixSocketPathFits(path)).toBe(true);
  expect(unixSocketPathFits(path + 'b')).toBe(false);
});
