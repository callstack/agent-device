import { afterAll, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from './png.ts';
import { resizePngBox, resizePngFileToScale } from './png-resize.ts';
import { terminatePngWorker } from './png-worker-client.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

afterAll(async () => {
  await terminatePngWorker();
});

test('resizePngFileToScale shrinks both dimensions proportionally', async () => {
  const filePath = tmpPngPath('scaled');
  const png = new PNG({ width: 10, height: 4 });
  for (let pixel = 0; pixel < png.width * png.height; pixel += 1) {
    setPngPixel(png, pixel % png.width, Math.floor(pixel / png.width), 40, 80, 120);
  }
  fs.writeFileSync(filePath, PNG.sync.write(png));

  await resizePngFileToScale(filePath, 0.3);

  const resized = PNG.sync.read(fs.readFileSync(filePath));
  assert.equal(resized.width, 3);
  assert.equal(resized.height, 1);
  assert.deepEqual(readPngPixel(resized, 2, 0), [40, 80, 120, 255]);
});

function tmpPngPath(prefix: string): string {
  return path.join(mkdtempForTestSync(`agent-device-png-${prefix}-`), 'image.png');
}

function setPngPixel(
  png: PNG,
  x: number,
  y: number,
  red: number,
  green: number,
  blue: number,
  alpha = 255,
): void {
  const offset = (y * png.width + x) * 4;
  png.data[offset] = red;
  png.data[offset + 1] = green;
  png.data[offset + 2] = blue;
  png.data[offset + 3] = alpha;
}

function readPngPixel(png: PNG, x: number, y: number): number[] {
  const offset = (y * png.width + x) * 4;
  return [
    png.data[offset] ?? 0,
    png.data[offset + 1] ?? 0,
    png.data[offset + 2] ?? 0,
    png.data[offset + 3] ?? 0,
  ];
}

test.each([2, 3])(
  'integer %ix boxes preserve independent RGBA rounding and row boundaries',
  (step) => {
    const source = new PNG({ width: 2 * step, height: 2 * step });
    for (let y = 0; y < source.height; y++) {
      for (let x = 0; x < source.width; x++) {
        setPngPixel(source, x, y, 255, x, y, x + y);
      }
    }
    const resized = resizePngBox(source, 2, 2);
    assert.deepEqual(readPngPixel(resized, 0, 0), [255, 1, 1, step - 1]);
    assert.deepEqual(readPngPixel(resized, 1, 0), [255, step + 1, 1, 2 * step - 1]);
    assert.deepEqual(readPngPixel(resized, 0, 1), [255, 1, step + 1, 2 * step - 1]);
    assert.deepEqual(readPngPixel(resized, 1, 1), [255, step + 1, step + 1, 3 * step - 1]);
  },
);

test('an unaligned 2x RGBA source keeps its own byte offset', () => {
  const source = new PNG({ width: 2, height: 2 });
  source.data = Buffer.alloc(17, 255).subarray(1);
  setPngPixel(source, 1, 0, 0, 1, 2, 3);
  assert.deepEqual(readPngPixel(resizePngBox(source, 1, 1), 0, 0), [191, 192, 192, 192]);
});
