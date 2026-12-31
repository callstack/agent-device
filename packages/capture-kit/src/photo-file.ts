import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '@agent-device/kernel/errors';
import { detectScreenshotImageFormat, type ScreenshotImageFormat } from './screenshot-image.ts';

const SIGNATURE_BYTES = 8;
const EXTENSIONS = { jpeg: 'jpg', png: 'png' } as const satisfies Record<
  ScreenshotImageFormat,
  string
>;

/** Names a local photo. Its first bytes decide the extension, never the name the file came with. */
export async function requirePhotoFile(
  photoPath: string,
): Promise<Readonly<{ name: string; extension: 'jpg' | 'png' }>> {
  const format = detectScreenshotImageFormat(await readSignature(photoPath));
  if (!format) {
    throw new AppError('INVALID_ARGS', `Not a JPEG or PNG photo: ${photoPath}`, {
      hint: 'Pass one JPEG or PNG file. The content of the file decides, not its name.',
      dispatched: 'no',
    });
  }
  return { name: path.parse(photoPath).name, extension: EXTENSIONS[format] };
}

async function readSignature(photoPath: string): Promise<Buffer> {
  try {
    if (!(await stat(photoPath)).isFile()) return Buffer.alloc(0);
    const file = await open(photoPath);
    try {
      const signature = Buffer.alloc(SIGNATURE_BYTES);
      const { bytesRead } = await file.read(signature, 0, SIGNATURE_BYTES, 0);
      return signature.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch (error) {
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
