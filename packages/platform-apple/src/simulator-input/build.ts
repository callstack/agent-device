import path from 'node:path';
import { hostHomeDirectory } from '@agent-device/host-kit/host-file';

import { findProjectRoot } from '@agent-device/host-kit/version';
import {
  ensureNativeBuildCacheEntry,
  execNativeBuildClang,
  fingerprintNativeBuildSource,
} from '../native-build/cache.ts';
import { createNativeBuildDeadline } from '../native-build/deadline.ts';
import { nativeBuildError } from '../native-build/errors.ts';

import {
  COLD_TOOLCHAIN_PROBE_TIMEOUT_MS,
  readHostToolchainIdentity,
  type HostToolchainIdentity,
} from '../native-build/toolchain-identity.ts';
import {
  simulatorBuildHost,
  verifyDisplayToolchain,
  type DisplayToolchain,
} from '../simulator-display/build.ts';

export const SIMULATOR_INPUT_BUILD_MS = 60_000;

/** Every file the binary is made of. A file that is missing here would not rebuild a stale binary. */
export const SIMULATOR_INPUT_SOURCES = [
  'SimulatorInput.m',
  'SimulatorHID.h',
  'Alert.h',
  'Contact.h',
  'Supervisor.h',
  'TextInput.h',
  'Entitlements.plist',
] as const;

export function simulatorInputCompileArgs(
  input: Readonly<{
    architecture: HostToolchainIdentity['architecture'];
    root: string;
    binary: string;
  }>,
): string[] {
  return [
    '--sdk',
    'iphonesimulator',
    'clang',
    '-arch',
    input.architecture,
    '-mios-simulator-version-min=15.0',
    '-O2',
    '-fobjc-arc',
    '-Wall',
    '-Wextra',
    '-framework',
    'Foundation',
    '-framework',
    'CoreGraphics',
    '-Xlinker',
    '-sectcreate',
    '-Xlinker',
    '__TEXT',
    '-Xlinker',
    '__entitlements',
    '-Xlinker',
    path.join(input.root, 'Entitlements.plist'),
    path.join(input.root, 'SimulatorInput.m'),
    '-o',
    input.binary,
  ];
}

/** Compiles the helper that runs inside the simulator, or returns the cached one. */
export async function buildSimulatorInput(selection: DisplayToolchain): Promise<string> {
  const host = simulatorBuildHost(selection);
  const deadline = createNativeBuildDeadline(
    COLD_TOOLCHAIN_PROBE_TIMEOUT_MS + SIMULATOR_INPUT_BUILD_MS,
    undefined,
  );
  const root = path.join(findProjectRoot(), 'apple', 'simulator-input');
  const sourceHash = await fingerprintNativeBuildSource(
    host,
    root,
    SIMULATOR_INPUT_SOURCES,
    deadline,
  );
  const toolchain = await readHostToolchainIdentity(host, deadline);
  const { architecture } = toolchain;
  const entry = await ensureNativeBuildCacheEntry({
    host,
    deadline,
    cacheRoot: path.join(hostHomeDirectory(), '.agent-device', 'simulator-input'),
    lockDescription: 'iOS Simulator input helper cache',
    binaryFilename: 'simulator-input',
    keyInputs: {
      sourceHash,
      selection: selection.key,
      toolchain,
      compileArgv: simulatorInputCompileArgs({ architecture, root: '', binary: '' }),
    },
    build: async (binary) => {
      const result = await execNativeBuildClang({
        host,
        deadline,
        argv: simulatorInputCompileArgs({ architecture, root, binary }),
        budgetMs: SIMULATOR_INPUT_BUILD_MS,
        label: 'simulator input helper',
      });
      if (result.exitCode !== 0 || !host.exists(binary)) {
        throw nativeBuildError('unsupported', 'simulator-input-build-failed');
      }
      verifyDisplayToolchain(selection);
    },
  });
  verifyDisplayToolchain(selection);
  return entry.path;
}
