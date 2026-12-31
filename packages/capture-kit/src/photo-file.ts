import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '@agent-device/kernel/errors';
import { jpegSegments } from './screenshot-image-size.ts';
import { detectScreenshotImageFormat, type ScreenshotImageFormat } from './screenshot-image.ts';

const SIGNATURE_BYTES = 8;
const JPEG_SCAN_MARKER = 0xda;
const JPEG_END = Buffer.from([0xff, 0xd9]);
const PNG_CHUNK_OVERHEAD_BYTES = 12;
/** The check holds the whole photo in memory, and a remote caller can upload far more than a photo. */
const MAX_PHOTO_MEGABYTES = 256;
const EXTENSIONS = { jpeg: 'jpg', png: 'png' } as const satisfies Record<
  ScreenshotImageFormat,
  string
>;

/**
 * Names a local photo that runs to its end. The content decides the extension, never the name the
 * file came with.
 */
export async function requirePhotoFile(
  photoPath: string,
): Promise<Readonly<{ name: string; extension: 'jpg' | 'png' }>> {
  const bytes = await readPhoto(photoPath);
  const format = detectScreenshotImageFormat(bytes);
  if (!format) {
    throw new AppError('INVALID_ARGS', `Not a JPEG or PNG photo: ${photoPath}`, {
      hint: 'Pass one JPEG or PNG file. The content of the file decides, not its name.',
      dispatched: 'no',
    });
  }
  if (!(format === 'jpeg' ? isWholeJpeg(bytes) : isWholePng(bytes))) {
    throw new AppError('INVALID_ARGS', `The photo is cut off: ${photoPath}`, {
      hint: 'The file ends before its picture does. Save or download the photo again.',
      dispatched: 'no',
    });
  }
  return { name: path.parse(photoPath).name, extension: EXTENSIONS[format] };
}

/** The picture data of a JPEG cannot contain its end marker, but a thumbnail in the header does. */
function isWholeJpeg(bytes: Buffer): boolean {
  let scan = 2;
  for (const { offset, length } of jpegSegments(bytes)) scan = offset + length;
  while (bytes[scan + 1] === 0xff) scan += 1;
  return bytes[scan + 1] === JPEG_SCAN_MARKER && bytes.includes(JPEG_END, scan);
}

/** Walks the chunks to the last one: a preview in an early chunk is a PNG with its own last chunk. */
function isWholePng(bytes: Buffer): boolean {
  let chunk = SIGNATURE_BYTES;
  while (chunk + PNG_CHUNK_OVERHEAD_BYTES <= bytes.length) {
    if (bytes.toString('latin1', chunk + 4, chunk + 8) === 'IEND') return true;
    chunk += PNG_CHUNK_OVERHEAD_BYTES + bytes.readUInt32BE(chunk);
  }
  return false;
}

/** Reads the whole file only when its first bytes are those of a photo. */
async function readPhoto(photoPath: string): Promise<Buffer> {
  try {
    const stats = await stat(photoPath);
    if (!stats.isFile()) return Buffer.alloc(0);
    if (stats.size > MAX_PHOTO_MEGABYTES * 1024 * 1024) {
      throw new AppError(
        'INVALID_ARGS',
        `The photo is larger than ${MAX_PHOTO_MEGABYTES} MB: ${photoPath}`,
        { dispatched: 'no' },
      );
    }
    const file = await open(photoPath);
    try {
      const { buffer, bytesRead } = await file.read(
        Buffer.alloc(SIGNATURE_BYTES),
        0,
        SIGNATURE_BYTES,
        0,
      );
      const signature = buffer.subarray(0, bytesRead);
      return detectScreenshotImageFormat(signature) ? await file.readFile() : signature;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    const missing = code === 'ENOENT' || code === 'ENOTDIR';
    throw new AppError(
      'INVALID_ARGS',
      `${missing ? 'Photo not found' : 'Photo cannot be read'}: ${photoPath}`,
      { dispatched: 'no' },
      error,
    );
  }
}
