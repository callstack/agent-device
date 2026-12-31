import {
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
import { voiceDirectory } from './voice-launch.ts';
import { playClip } from './voice-clip.ts';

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
  try {
    const file = await hostFileStat(input.path).catch(() => undefined);
    if (!file?.isFile() || !file.size)
      throw new AppError('INVALID_ARGS', 'Expected a nonempty local audio file.');
    const dir = await makeHostTemporaryDirectory('agent-device-voice-');
    try {
      await playClip(route, dir, input.path, signal);
    } finally {
      await removeHostDirectory(dir);
    }
  } finally {
    busy.delete(route);
  }
}
