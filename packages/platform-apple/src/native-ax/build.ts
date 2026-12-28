import path from 'node:path';
import type { SnapshotSourceToolchainIdentity } from '../snapshot-source/cache-identity.ts';

/** Bridge translation units the native reader compiles as they are. */
const SHARED_BRIDGE_SOURCES = [
  'SnapshotBridge.m',
  'SnapshotBridgeCapture.m',
  'SnapshotBridgeSurfaceHosts.m',
] as const;

/** `NativeAxRuntime.m` and `NativeAxRequest.m` include the bridge file they extend. */
const NATIVE_AX_SOURCES = ['NativeAxClient.m', 'NativeAxRuntime.m', 'NativeAxRequest.m'] as const;

export const NATIVE_AX_SOURCE_FILENAMES = [
  ...NATIVE_AX_SOURCES,
  'NativeAxClient.h',
  'NativeAxRuntime.h',
] as const;

/** The `xcrun` argv for the reader. Its flags are those of `buildSnapshotBridgeCompileArgv`. */
export function buildNativeAxCompileArgv(
  input: Readonly<{
    architecture: SnapshotSourceToolchainIdentity['architecture'];
    appleRoot: string;
    outputPath: string;
  }>,
): readonly string[] {
  const bridgeRoot = path.join(input.appleRoot, 'snapshot-bridge');
  const nativeRoot = path.join(input.appleRoot, 'native-ax');
  return [
    '--sdk',
    'iphonesimulator',
    'clang',
    '-arch',
    input.architecture,
    '-mios-simulator-version-min=15.0',
    '-fobjc-arc',
    '-DAGENT_DEVICE_NATIVE_AX=1',
    '-Wall',
    '-Wextra',
    '-framework',
    'Foundation',
    '-framework',
    'CoreGraphics',
    '-I',
    bridgeRoot,
    ...SHARED_BRIDGE_SOURCES.map((source) => path.join(bridgeRoot, source)),
    ...NATIVE_AX_SOURCES.map((source) => path.join(nativeRoot, source)),
    '-o',
    input.outputPath,
  ];
}
