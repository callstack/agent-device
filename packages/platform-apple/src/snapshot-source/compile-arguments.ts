import path from 'node:path';
import { SNAPSHOT_BRIDGE_COMPILE_FILENAMES } from './cache-identity.ts';

export const SNAPSHOT_BRIDGE_MINIMUM_OS = '15.0';

export function buildSnapshotBridgeCompileArgv(
  input: Readonly<{
    architecture: 'arm64' | 'x86_64';
    sourceRoot: string;
    outputPath: string;
  }>,
): readonly string[] {
  return [
    '--sdk',
    'iphonesimulator',
    'clang',
    '-arch',
    input.architecture,
    `-mios-simulator-version-min=${SNAPSHOT_BRIDGE_MINIMUM_OS}`,
    '-fobjc-arc',
    '-Os',
    '-Wl,-x',
    '-Wall',
    '-Wextra',
    '-framework',
    'Foundation',
    '-framework',
    'CoreGraphics',
    ...SNAPSHOT_BRIDGE_COMPILE_FILENAMES.map((sourceFile) =>
      path.join(input.sourceRoot, sourceFile),
    ),
    '-o',
    input.outputPath,
  ];
}
