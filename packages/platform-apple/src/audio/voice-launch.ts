import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import {
  hostFileExistsSync,
  makeHostTemporaryDirectory,
  removeHostDirectory,
} from '@agent-device/host-kit/host-file';
import { type DeviceInfo, resolveDeviceAppleOs } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { runAppleToolCommand } from '../core/tool-provider.ts';
import { runSimctlForDevice } from '../core/simctl-execution.ts';

const routes = new Map<string, string>();
function key(device: DeviceInfo, bundle: string) {
  return JSON.stringify([device.simulatorSetPath, device.id, bundle]);
}
export function voiceDirectory(device: DeviceInfo, bundle: string) {
  return routes.get(key(device, bundle));
}

export async function forgetVoiceApp(device: DeviceInfo, bundle: string) {
  const id = key(device, bundle);
  const old = routes.get(id);
  if (old) {
    routes.delete(id);
    await removeHostDirectory(old);
  }
}

function sourcePath() {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (dirname(dir) !== dir) {
    const candidate = join(dir, 'apple', 'voice', 'microphone.c');
    if (hostFileExistsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new AppError('COMMAND_FAILED', 'The bundled iOS microphone helper is missing.');
}

export async function launchVoiceApp(device: DeviceInfo, bundle: string, args: string[]) {
  if (
    device.kind !== 'simulator' ||
    resolveDeviceAppleOs(device) !== 'ios' ||
    !/^([a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+$/.test(bundle) ||
    /^com\.apple\./i.test(bundle)
  ) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'Use --voice with your own installed iOS Simulator test app.',
    );
  }
  const dir = await makeHostTemporaryDirectory('agent-device-mic-');
  try {
    const library = join(dir, 'Microphone.dylib');
    const arch = (
      await runAppleToolCommand('/usr/bin/uname', ['-m'], { timeoutMs: 3000 })
    ).stdout.trim();
    if (arch !== 'arm64' && arch !== 'x86_64')
      throw new AppError('UNSUPPORTED_OPERATION', 'Unsupported simulator architecture.');
    await runAppleToolCommand(
      'xcrun',
      [
        '--sdk',
        'iphonesimulator',
        'clang',
        '-target',
        arch + '-apple-ios15.0-simulator',
        '-O2',
        '-dynamiclib',
        '-fblocks',
        '-framework',
        'CoreAudio',
        // The simulator exports HAL entry points absent from the iOS SDK stubs.
        '-Wl,-U,_AudioDeviceCreateIOProcID,-U,_AudioDeviceDestroyIOProcID',
        '-Wl,-U,_AudioDeviceStart,-U,_AudioObjectGetPropertyData',
        sourcePath(),
        '-o',
        library,
      ],
      { timeoutMs: 30000 },
    );
    await runAppleToolCommand('/usr/bin/codesign', ['--sign', '-', '--force', library], {
      timeoutMs: 10000,
    });
    await runSimctlForDevice(
      device,
      ['launch', '--terminate-running-process', device.id, bundle, ...args],
      {
        envOverrides: {
          SIMCTL_CHILD_AGENT_DEVICE_VOICE_DIR: dir,
          SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: library,
        },
        timeoutMs: 15000,
      },
    );
    await forgetVoiceApp(device, bundle);
    for (let i = 0; i < 100; i++) {
      if (hostFileExistsSync(join(dir, 'ready'))) {
        routes.set(key(device, bundle), dir);
        return;
      }
      await wait(50);
    }
    throw new AppError(
      'COMMAND_FAILED',
      'The test app launched without confirming its microphone helper. Check the simulator architecture and app launch logs.',
    );
  } catch (error) {
    await removeHostDirectory(dir);
    throw error;
  }
}
