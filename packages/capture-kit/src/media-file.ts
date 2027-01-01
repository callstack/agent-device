import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AddMediaInput } from '@agent-device/contracts/app-deployment-runtime';
import { AppError } from '@agent-device/kernel/errors';
import { detectScreenshotImageFormat } from './screenshot-image.ts';

const SIGNATURE_BYTES = 12;
/** HEIC and AVIF photos start with an `ftyp` box too, so only the brand tells a video. */
const MP4_BRAND = /^ftyp(?:isom|iso[2-6]|mp4[12]|avc1|dash|MSNV)$/;
const MOV_BRAND = 'ftypqt  ';

type MediaType = Pick<AddMediaInput, 'kind' | 'extension'>;

/** Names a local photo or video. Its first bytes decide the type, never the name the file came with. */
export async function requireMediaFile(
  mediaPath: string,
): Promise<MediaType & Pick<AddMediaInput, 'name'>> {
  const type = detectMediaType(await readSignature(mediaPath));
  if (!type) {
    throw new AppError('INVALID_ARGS', `Not a JPEG, PNG, MP4 or MOV file: ${mediaPath}`, {
      hint: 'Pass one JPEG or PNG photo, or one MP4 or MOV video. The content of the file decides, not its name.',
      dispatched: 'no',
    });
  }
  return { name: path.parse(mediaPath).name, ...type };
}

function detectMediaType(signature: Buffer): MediaType | undefined {
  const photo = detectScreenshotImageFormat(signature);
  if (photo) return { kind: 'photo', extension: photo === 'jpeg' ? 'jpg' : 'png' };
  const brand = signature.toString('latin1', 4);
  if (brand === MOV_BRAND) return { kind: 'video', extension: 'mov' };
  return MP4_BRAND.test(brand) ? { kind: 'video', extension: 'mp4' } : undefined;
}

async function readSignature(mediaPath: string): Promise<Buffer> {
  try {
    if (!(await stat(mediaPath)).isFile()) return Buffer.alloc(0);
    const file = await open(mediaPath);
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
      `${missing ? 'File not found' : 'File cannot be read'}: ${mediaPath}`,
      { dispatched: 'no' },
      error,
    );
  }
}
