import type { MicrophoneInput } from '@agent-device/contracts/audio-probe-runtime';
import { AppError } from '@agent-device/kernel/errors';
export function parseMicrophoneInput(
  command: 'speak' | 'inject-audio',
  args: readonly string[],
): MicrophoneInput {
  const [value] = args;
  if (args.length !== 1 || !value?.trim())
    throw new AppError('INVALID_ARGS', command + ' requires one nonempty argument.');
  if (command === 'speak') {
    if (value.length > 1000 || Array.from(value).length > 500 || value.includes('\0'))
      throw new AppError('INVALID_ARGS', 'Use a phrase up to 500 characters without NUL.');
    return { text: value };
  }
  const limit = 512 * 1024;
  const bytes =
    value.length <= Math.ceil(limit / 3) * 4 ? Buffer.from(value, 'base64') : Buffer.alloc(0);
  if (
    bytes.length < 44 ||
    bytes.length > limit ||
    bytes.toString('base64') !== value ||
    bytes.toString('latin1', 0, 4) !== 'RIFF' ||
    bytes.toString('latin1', 8, 12) !== 'WAVE'
  )
    throw new AppError('INVALID_ARGS', 'Expected a base64 WAV file up to 512 KiB.');
  return { audioBase64: value };
}
