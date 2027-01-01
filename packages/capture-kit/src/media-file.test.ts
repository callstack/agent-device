import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';
import { requireMediaFile } from './media-file.ts';

const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const ftyp = (brand: string) => Buffer.from(`\0\0\0\u0014ftyp${brand}\0\0\0\0`, 'latin1');

function mediaFile(name: string, bytes: Buffer): string {
  const file = path.join(mkdtempForTestSync('agent-device-media-file-'), name);
  fs.writeFileSync(file, bytes);
  return file;
}

test.each([
  ['receipt.jpg', JPEG, { name: 'receipt', kind: 'photo', extension: 'jpg' }],
  ['receipt.png', PNG, { name: 'receipt', kind: 'photo', extension: 'png' }],
  ['receipt.PNG', JPEG, { name: 'receipt', kind: 'photo', extension: 'jpg' }],
  ['receipt', PNG, { name: 'receipt', kind: 'photo', extension: 'png' }],
  ['my receipt.v2.jpeg', JPEG, { name: 'my receipt.v2', kind: 'photo', extension: 'jpg' }],
  ['clip.mp4', ftyp('isom'), { name: 'clip', kind: 'video', extension: 'mp4' }],
  ['clip.mov', ftyp('mp42'), { name: 'clip', kind: 'video', extension: 'mp4' }],
  ['clip', ftyp('qt  '), { name: 'clip', kind: 'video', extension: 'mov' }],
] as const)('names %s by its content', async (name, bytes, expected) => {
  await expect(requireMediaFile(mediaFile(name, bytes))).resolves.toEqual(expected);
});

const MP4_BRANDS =
  'isom iso2 iso3 iso4 iso5 iso6 iso7 iso8 iso9 isoa isob isoc isod isoe mp41 mp42 avc1 dash MSNV';
test.each(MP4_BRANDS.split(' '))('takes the brand %s as an MP4', async (brand) => {
  await expect(requireMediaFile(mediaFile('clip', ftyp(brand)))).resolves.toMatchObject({
    extension: 'mp4',
  });
});

test('follows a symbolic link to a photo', async () => {
  const target = mediaFile('original.jpg', JPEG);
  const link = path.join(path.dirname(target), 'linked.jpg');
  fs.symlinkSync(target, link);

  await expect(requireMediaFile(link)).resolves.toEqual({
    name: 'linked',
    kind: 'photo',
    extension: 'jpg',
  });
});

test.each([
  ['text', Buffer.from('hello\n')],
  ['an empty file', Buffer.alloc(0)],
  ['a cut PNG signature', PNG.subarray(0, 7)],
  ['a GIF', Buffer.from('GIF89a')],
  ['a HEIC photo', ftyp('heic')],
  ['an AVIF photo', ftyp('avif')],
  ['an M4A sound', ftyp('M4A ')],
  ['a 3GP video', ftyp('3gp4')],
  ['an M4V video', ftyp('M4V ')],
  ['a cut brand', ftyp('isom').subarray(0, 11)],
] as const)('refuses %s whatever its name', async (_label, bytes) => {
  await expect(requireMediaFile(mediaFile('broken.mp4', bytes))).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: expect.stringContaining('Not a JPEG, PNG, MP4 or MOV file'),
    details: { dispatched: 'no' },
  });
});

test('refuses a missing file', async () => {
  const missing = path.join(mkdtempForTestSync('agent-device-media-file-'), 'missing.jpg');
  await expect(requireMediaFile(missing)).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: `File not found: ${missing}`,
    details: { dispatched: 'no' },
  });
});

test('refuses a directory without reading it', async () => {
  const directory = mkdtempForTestSync('agent-device-media-file-');
  await expect(requireMediaFile(directory)).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: expect.stringContaining('Not a JPEG, PNG, MP4 or MOV file'),
    details: { dispatched: 'no' },
  });
});
