import assert from 'node:assert/strict';
import { test } from 'vitest';
import { findConnectedMaskComponents } from './screenshot-diff-components.ts';

function components(...rows: string[]): number[][] {
  const mask = Uint8Array.from(rows.join(''), Number);
  const original = mask.slice();
  const result = findConnectedMaskComponents({
    mask,
    width: rows[0]!.length,
    height: rows.length,
    hooks: {
      create: (): number[] => [],
      visit: (pixels, index) => pixels.push(index),
    },
  });
  assert.deepEqual(mask, original);
  return result.map((pixels) => pixels.sort((a, b) => a - b));
}

test('diagonal bridges join runs in both directions without double counting', () => {
  assert.deepEqual(components('1000001', '0110110', '0011100'), [[0, 6, 8, 9, 11, 12, 16, 17, 18]]);
});

test('row edges stay separate and components retain first-pixel order', () => {
  assert.deepEqual(components('00001', '10000', '00001', '10000'), [[4], [5], [14], [15]]);
});

test('single rows and columns retain gaps', () => {
  assert.deepEqual(components('11011'), [
    [0, 1],
    [3, 4],
  ]);
  assert.deepEqual(components('1', '1', '0', '1'), [[0, 1], [3]]);
  assert.deepEqual(components('0'), []);
});

test('a tall solid region visits every pixel once', () => {
  const rows = Array<string>(4096).fill('11111111');
  assert.deepEqual(components(...rows), [Array.from({ length: rows.length * 8 }, (_, i) => i)]);
});
