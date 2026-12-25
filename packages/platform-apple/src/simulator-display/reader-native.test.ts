import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'vitest';
import { PNG } from '@agent-device/capture-kit/png';
import { runCmd } from '@agent-device/host-kit/command';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';

test.skipIf(process.platform !== 'darwin')(
  'the display reader checks the boot and panels, rotates only opaque pixels and averages whole blocks',
  async () => {
    const dir = await mkdtempForTest('simulator-display-');
    try {
      const binary = path.join(dir, 'pixels');
      const build = await runCmd(
        'xcrun',
        [
          '--sdk',
          'macosx',
          'clang',
          '-O3',
          '-fobjc-arc',
          '-Wall',
          '-Wextra',
          '-Werror',
          '-framework',
          'Foundation',
          '-framework',
          'IOSurface',
          '-lz',
          '-I',
          path.resolve(import.meta.dirname, '../../../../apple/simulator-framebuffer'),
          path.join(import.meta.dirname, 'fixtures/pixels.m'),
          '-o',
          binary,
        ],
        { allowFailure: true, timeoutMs: 30_000 },
      );
      assert.equal(build.exitCode, 0, build.stderr);
      const result = await runCmd(binary, [], { allowFailure: true, timeoutMs: 5000 });
      assert.equal(result.exitCode, 0, result.stderr);
      const images = result.stdout.trim().split('\n');
      assert.equal(images.length, 12);
      for (const [i, image] of images.entries()) {
        checkImage(PNG.sync.read(Buffer.from(image, 'base64')), Math.floor(i / 4) + 1, i % 4);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  45_000,
);

function checkImage(png: PNG, step: number, turns: number) {
  const width = 12 / step;
  const height = 18 / step;
  assert.equal(png.width, turns % 2 ? height : width);
  assert.equal(png.height, turns % 2 ? width : height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let [u, v, h] = [x, y, height];
      for (let i = 0; i < turns; i++) [u, v, h] = [h - 1 - v, u, i % 2 ? height : width];
      const offset = (v * png.width + u) * 4;
      const cx = x * step + (step - 1) / 2;
      const cy = y * step + (step - 1) / 2;
      assert.deepEqual(
        [...png.data.subarray(offset, offset + 4)],
        [Math.round(255 - 12 * cy - 3 * cx), Math.round(21 * cx), Math.round(15 * cy), 255],
      );
    }
  }
}
