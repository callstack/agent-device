import fs from 'node:fs';
import path from 'node:path';
import { encode as encodeJpeg } from 'jpeg-js';
import { PNG as PngImage } from 'pngjs';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';
import { requirePhotoFile } from './photo-file.ts';

const PIXELS = { width: 16, height: 16, data: Buffer.alloc(16 * 16 * 4, 0x7f) };
const JPEG = encodeJpeg(PIXELS, 90).data;
const PNG = PngImage.sync.write(Object.assign(new PngImage({ width: 16, height: 16 }), PIXELS));

function jpegWithThumbnail(): Buffer {
  const exif = Buffer.concat([Buffer.from('Exif\0\0'), JPEG, Buffer.alloc(8)]);
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([JPEG.subarray(0, 2), header, exif, JPEG.subarray(2)]);
}

function pngWithPreview(): Buffer {
  const chunk = Buffer.concat([Buffer.alloc(4), Buffer.from('caBX'), PNG, Buffer.alloc(4)]);
  chunk.writeUInt32BE(PNG.length, 0);
  return Buffer.concat([PNG.subarray(0, 33), chunk, PNG.subarray(33)]);
}

function photoFile(name: string, bytes: Buffer): string {
  const file = path.join(mkdtempForTestSync('agent-device-photo-file-'), name);
  fs.writeFileSync(file, bytes);
  return file;
}

test.each([
  ['receipt.jpg', JPEG, { name: 'receipt', extension: 'jpg' }],
  ['receipt.png', PNG, { name: 'receipt', extension: 'png' }],
  ['receipt.PNG', JPEG, { name: 'receipt', extension: 'jpg' }],
  ['receipt', PNG, { name: 'receipt', extension: 'png' }],
  ['my receipt.v2.jpeg', JPEG, { name: 'my receipt.v2', extension: 'jpg' }],
] as const)('names the photo %s by its content', async (name, bytes, expected) => {
  await expect(requirePhotoFile(photoFile(name, bytes))).resolves.toEqual(expected);
});

test('follows a symbolic link to a photo', async () => {
  const target = photoFile('original.jpg', JPEG);
  const link = path.join(path.dirname(target), 'linked.jpg');
  fs.symlinkSync(target, link);

  await expect(requirePhotoFile(link)).resolves.toEqual({ name: 'linked', extension: 'jpg' });
});

test.each([
  ['text', Buffer.from('hello\n')],
  ['an empty file', Buffer.alloc(0)],
  ['a cut PNG signature', PNG.subarray(0, 7)],
  ['a GIF', Buffer.from('GIF89a')],
] as const)('refuses %s under a .jpg name', async (_label, bytes) => {
  await expect(requirePhotoFile(photoFile('broken.jpg', bytes))).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: expect.stringContaining('Not a JPEG or PNG photo'),
    details: { dispatched: 'no' },
  });
});

test.each([
  ['a JPEG that ends in its header', JPEG.subarray(0, 20)],
  ['a JPEG that ends in its picture', JPEG.subarray(0, -10)],
  [
    'a JPEG with a whole thumbnail in a cut header',
    jpegWithThumbnail().subarray(0, JPEG.length + 14),
  ],
  ['a JPEG with a whole thumbnail and a cut picture', jpegWithThumbnail().subarray(0, -10)],
  ['a PNG that ends in its header', PNG.subarray(0, 24)],
  ['a PNG that ends in its picture', PNG.subarray(0, -5)],
  ['a PNG with a whole preview and a cut picture', pngWithPreview().subarray(0, -20)],
] as const)('refuses %s', async (_label, bytes) => {
  await expect(requirePhotoFile(photoFile('cut.jpg', bytes))).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: expect.stringContaining('The photo is cut off'),
    details: { dispatched: 'no' },
  });
});

test.each([
  ['a JPEG with a thumbnail', jpegWithThumbnail()],
  ['a JPEG with data after its picture', Buffer.concat([JPEG, Buffer.from([0xff, 0xda, 0x00])])],
  ['a PNG with a preview', pngWithPreview()],
  ['a PNG with data after its picture', Buffer.concat([PNG, Buffer.from('more')])],
] as const)('accepts %s', async (_label, bytes) => {
  await expect(requirePhotoFile(photoFile('whole.jpg', bytes))).resolves.toMatchObject({
    name: 'whole',
  });
});

test('refuses a photo that is too large to check', async () => {
  const file = photoFile('large.jpg', JPEG);
  fs.truncateSync(file, 256 * 1024 * 1024 + 1);

  await expect(requirePhotoFile(file)).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: `The photo is larger than 256 MB: ${file}`,
    details: { dispatched: 'no' },
  });
});

test('refuses a missing file', async () => {
  const missing = path.join(mkdtempForTestSync('agent-device-photo-file-'), 'missing.jpg');
  await expect(requirePhotoFile(missing)).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: `Photo not found: ${missing}`,
    details: { dispatched: 'no' },
  });
});

test('refuses a directory without reading it', async () => {
  const directory = mkdtempForTestSync('agent-device-photo-file-');
  await expect(requirePhotoFile(directory)).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: expect.stringContaining('Not a JPEG or PNG photo'),
    details: { dispatched: 'no' },
  });
});
