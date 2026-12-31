import { join } from 'node:path';
import {
  readHostBinaryFile,
  writeHostBinaryFile,
  renameHostPath,
  unlinkHostFile,
  makeHostTemporaryDirectory,
  hostFileStat,
  removeHostDirectory,
} from '@agent-device/host-kit/host-file';
import { hostPlatform } from '@agent-device/host-kit/process';
import type { MicrophoneInput } from '@agent-device/contracts/audio-probe-runtime';
import {
  unavailableFact,
  type RuntimeOperationFact,
} from '@agent-device/contracts/platform-runtime';
import { resolveDeviceAppleOs, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { voiceDirectory, waitForVoiceMarker } from './voice-launch.ts';
import { randomBytes } from 'node:crypto';
import { runAppleToolCommand } from '../core/tool-provider.ts';

export function microphoneFact(device: DeviceInfo): RuntimeOperationFact {
  if (device.kind !== 'simulator' || resolveDeviceAppleOs(device) !== 'ios')
    return unavailableFact('unsupported-device-kind', 'Select a local iOS Simulator.');
  if (hostPlatform() !== 'darwin')
    return unavailableFact('unsupported-device-backend', 'Microphone injection requires macOS.');
  return { available: true };
}

const busy = new Set<string>();
export async function injectMicrophone(
  device: DeviceInfo,
  input: MicrophoneInput,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!input.path?.trim()) throw new AppError('INVALID_ARGS', 'Use mic play <file>.');
  const route = input.appBundleId ? voiceDirectory(device, input.appBundleId) : undefined;
  if (!route)
    throw new AppError(
      'INVALID_ARGS',
      'Start a test app with open --voice in this session before sending audio.',
    );
  if (busy.has(route)) throw new AppError('COMMAND_FAILED', 'This microphone route is busy.');
  busy.add(route);
  let dir: string | undefined;
  try {
    const file = await hostFileStat(input.path).catch(() => undefined);
    if (!file?.isFile() || !file.size)
      throw new AppError('INVALID_ARGS', 'Expected a nonempty local audio file.');
    dir = await makeHostTemporaryDirectory('agent-device-voice-');
    await playClip(route, dir, input.path, signal);
  } finally {
    busy.delete(route);
    if (dir) await removeHostDirectory(dir);
  }
}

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

async function playClip(route: string, dir: string, audio: string, signal: AbortSignal) {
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
    await waitForVoiceMarker(
      ack,
      'No microphone playback confirmation. Check microphone permission, start listening, and reopen with --voice if the app restarted.',
      ms,
      signal,
    );
  } finally {
    await Promise.all(
      [input, ack].map((file) =>
        unlinkHostFile(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        }),
      ),
    );
  }
}
