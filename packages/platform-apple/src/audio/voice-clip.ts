import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  readHostBinaryFile,
  writeHostBinaryFile,
  hostFileStat,
  hostFileExistsSync,
  renameHostPath,
  unlinkHostFile,
} from '@agent-device/host-kit/host-file';
import { randomBytes } from 'node:crypto';
import { AppError } from '@agent-device/kernel/errors';
import { runAppleToolCommand } from '../core/tool-provider.ts';

const bytesPerSecond = 48000 * 2;
const maxBytes = 30 * bytesPerSecond;

export function singlePlayWav(wav: Buffer) {
  const invalid = () =>
    new AppError('INVALID_ARGS', 'Expected up to 30 seconds of converted 48 kHz mono PCM audio.');
  if (wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE')
    throw invalid();
  let format: Buffer | undefined;
  for (let i = 12; i + 8 <= wav.length;) {
    const tag = wav.toString('latin1', i, i + 4);
    const size = wav.readUInt32LE(i + 4);
    const start = i + 8;
    if (start + size > wav.length) throw invalid();
    if (tag === 'fmt ' && size >= 16) format = wav.subarray(start, start + 16);
    if (tag === 'data') {
      if (
        !format ||
        format.readUInt16LE(0) !== 1 ||
        format.readUInt16LE(2) !== 1 ||
        format.readUInt32LE(4) !== 48000 ||
        format.readUInt16LE(14) !== 16 ||
        !size ||
        size % 2 ||
        size > maxBytes
      )
        throw invalid();
      return {
        pcm: wav.subarray(start, start + size),
        ms: Math.ceil((size * 1000) / bytesPerSecond),
      };
    }
    i = start + size + (size % 2);
  }
  throw invalid();
}

export async function playClip(route: string, dir: string, audio: string, signal: AbortSignal) {
  const normalized = join(dir, 'normalized.wav');
  const path = join(dir, 'request');
  await runAppleToolCommand(
    '/usr/bin/afconvert',
    ['-f', 'WAVE', '-d', 'LEI16@48000', '-c', '1', audio, normalized],
    { signal, timeoutMs: 10000 },
  );
  if ((await hostFileStat(normalized)).size > maxBytes + 65536)
    throw new AppError('INVALID_ARGS', 'Use at most 30 seconds of audio.');
  const { pcm, ms } = singlePlayWav(await readHostBinaryFile(normalized, { signal }));
  const id = randomBytes(16).toString('hex');
  const ack = join(route, id);
  const input = join(route, 'input');
  await writeHostBinaryFile(path, Buffer.concat([Buffer.from(id), pcm]));
  signal.throwIfAborted();
  await renameHostPath(path, input);
  try {
    const deadline = Date.now() + ms + 5000;
    while (Date.now() < deadline) {
      if (hostFileExistsSync(ack)) return;
      await wait(50, undefined, { signal });
    }
    throw new AppError(
      'COMMAND_FAILED',
      'No microphone playback confirmation. Check microphone permission, start listening, and reopen with --voice if the app restarted.',
    );
  } finally {
    await Promise.all(
      [input, ack].map(async (file) => {
        try {
          await unlinkHostFile(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }),
    );
  }
}
