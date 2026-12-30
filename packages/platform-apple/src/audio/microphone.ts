import {
  makeHostTemporaryDirectory,
  writeHostTextFile,
  writeHostBinaryFile,
  removeHostDirectory,
} from '@agent-device/host-kit/host-file';
import { hostPlatform } from '@agent-device/host-kit/process';
import { join } from 'node:path';
import type { MicrophoneInput } from '@agent-device/contracts/audio-probe-runtime';
import type { RuntimeOperationFact } from '@agent-device/contracts/platform-runtime';
import { resolveDeviceAppleOs, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { runAppleToolCommand } from '../core/tool-provider.ts';
import { voiceDirectory } from './voice-launch.ts';
import { playClip } from './voice-clip.ts';

export function microphoneFact(device: DeviceInfo): RuntimeOperationFact {
  if (device.kind !== 'simulator' || resolveDeviceAppleOs(device) !== 'ios')
    return {
      available: false,
      reason: 'unsupported-device-kind',
      hint: 'Select a local iOS Simulator.',
    };
  if (hostPlatform() !== 'darwin')
    return {
      available: false,
      reason: 'unsupported-device-backend',
      hint: 'Microphone injection requires macOS.',
    };
  return { available: true };
}

const busy = new Set<string>();
export async function injectMicrophone(
  device: DeviceInfo,
  input: MicrophoneInput,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if ((input.text === undefined) === (input.audioBase64 === undefined)) {
    throw new AppError('INVALID_ARGS', 'Provide exactly one of text or audioBase64.');
  }
  const route = input.appBundleId ? voiceDirectory(device, input.appBundleId) : undefined;
  if (!route)
    throw new AppError(
      'INVALID_ARGS',
      'Start a test app with open --voice in this session before sending audio.',
    );
  if (busy.has(route)) throw new AppError('COMMAND_FAILED', 'This microphone route is busy.');
  busy.add(route);
  try {
    const dir = await makeHostTemporaryDirectory('agent-device-voice-');
    try {
      const audio = join(dir, input.text !== undefined ? 'speech.aiff' : 'fixture.wav');
      if (input.text !== undefined) {
        const phrase = join(dir, 'phrase.txt');
        await writeHostTextFile(phrase, input.text);
        await runAppleToolCommand('/usr/bin/say', ['-f', phrase, '-o', audio], {
          signal,
          timeoutMs: 15000,
        });
      } else {
        await writeHostBinaryFile(audio, Buffer.from(input.audioBase64, 'base64'));
      }
      await playClip(route, dir, audio, signal);
    } finally {
      await removeHostDirectory(dir);
    }
  } finally {
    busy.delete(route);
  }
}
