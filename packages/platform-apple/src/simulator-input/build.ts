import path from 'node:path';
import type { HostToolchainIdentity } from '../native-build/toolchain-identity.ts';

export const SIMULATOR_INPUT_BUILD_MS = 60_000;

/** Every file the binary is made of. A file that is missing here would not rebuild a stale binary. */
export const SIMULATOR_INPUT_SOURCES = [
  'SimulatorInput.m',
  'SimulatorHID.h',
  'Contact.h',
  'Supervisor.h',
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
