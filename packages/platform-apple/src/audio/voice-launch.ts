import { join } from 'node:path';
import { findProjectRoot } from '@agent-device/host-kit/version';
import {
  ensureNativeBuildCacheEntry,
  fingerprintNativeBuildSource,
  execNativeBuildClang,
} from '../native-build/cache.ts';
import { createNativeBuildHost } from '../native-build/host.ts';
import { createNativeBuildDeadline } from '../native-build/deadline.ts';
import {
  readHostToolchainIdentity,
  COLD_TOOLCHAIN_PROBE_TIMEOUT_MS,
} from '../native-build/toolchain-identity.ts';
import { setTimeout as wait } from 'node:timers/promises';
import {
  hostFileExistsSync,
  hostHomeDirectory,
  makeHostTemporaryDirectory,
  removeHostDirectory,
} from '@agent-device/host-kit/host-file';
import type { DeviceInfo } from '@agent-device/kernel/device';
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

function detachVoiceApp(device: DeviceInfo, bundle: string) {
  const id = key(device, bundle);
  const old = routes.get(id);
  routes.delete(id);
  return old;
}

export async function forgetVoiceApp(device: DeviceInfo, bundle: string) {
  const old = detachVoiceApp(device, bundle);
  if (old) await removeHostDirectory(old);
}

async function microphoneLibrary(signal?: AbortSignal) {
  const host = createNativeBuildHost(runAppleToolCommand);
  const deadline = createNativeBuildDeadline(COLD_TOOLCHAIN_PROBE_TIMEOUT_MS + 40000, signal);
  const root = join(findProjectRoot(), 'apple', 'voice');
  const [sourceHash, toolchain] = await Promise.all([
    fingerprintNativeBuildSource(host, root, ['microphone.c'], deadline),
    readHostToolchainIdentity(host, deadline),
  ]);
  // The simulator exports HAL entry points absent from the iOS SDK stubs.
  const flags = [
    '--sdk',
    'iphonesimulator',
    'clang',
    '-target',
    toolchain.architecture + '-apple-ios15.0-simulator',
    '-O2',
    '-dynamiclib',
    '-fblocks',
    '-framework',
    'CoreAudio',
    '-Wl,-U,_AudioDeviceCreateIOProcID,-U,_AudioDeviceDestroyIOProcID',
    '-Wl,-U,_AudioDeviceStart,-U,_AudioObjectGetPropertyData',
  ];
  return ensureNativeBuildCacheEntry({
    host,
    deadline,
    cacheRoot: join(hostHomeDirectory(), '.agent-device', 'microphone'),
    binaryFilename: 'Microphone.dylib',
    lockDescription: 'iOS Simulator microphone helper cache',
    keyInputs: { sourceHash, toolchain, flags },
    build: async (output) => {
      const result = await execNativeBuildClang({
        host,
        deadline,
        argv: [...flags, join(root, 'microphone.c'), '-o', output],
        budgetMs: 30000,
        label: 'microphone helper',
      });
      signal?.throwIfAborted();
      if (result.exitCode !== 0)
        throw new AppError('COMMAND_FAILED', 'Could not compile the simulator microphone helper.');
      await runAppleToolCommand('/usr/bin/codesign', ['--sign', '-', '--force', output], {
        signal,
        timeoutMs: 10000,
      });
    },
  });
}

export async function launchVoiceApp(
  device: DeviceInfo,
  bundle: string,
  args: string[],
  signal?: AbortSignal,
) {
  if (!/^([a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+$/.test(bundle) || /^com\.apple\./i.test(bundle)) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'Use --voice with your own installed iOS Simulator test app.',
    );
  }
  const dir = await makeHostTemporaryDirectory('agent-device-mic-');
  try {
    const library = await microphoneLibrary(signal);
    signal?.throwIfAborted();
    const old = detachVoiceApp(device, bundle);
    try {
      await runSimctlForDevice(
        device,
        ['launch', '--terminate-running-process', device.id, bundle, ...args],
        {
          envOverrides: {
            SIMCTL_CHILD_AGENT_DEVICE_VOICE_DIR: dir,
            SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: library.path,
          },
          signal,
          timeoutMs: 15000,
        },
      );
    } finally {
      if (old) await removeHostDirectory(old);
    }
    await waitForVoiceMarker(
      join(dir, 'ready'),
      'The test app launched without confirming its microphone helper. Check the simulator architecture and app launch logs.',
      0,
      signal,
    );
    routes.set(key(device, bundle), dir);
  } catch (error) {
    await removeHostDirectory(dir);
    throw error;
  }
}

export async function waitForVoiceMarker(
  path: string,
  message: string,
  durationMs = 0,
  signal?: AbortSignal,
) {
  const deadline = Date.now() + durationMs + 5000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (hostFileExistsSync(path)) return;
    await wait(50, undefined, { signal });
  }
  throw new AppError('COMMAND_FAILED', message);
}
