import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';
import { requirePhotoFile } from './photo-file.ts';

const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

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
