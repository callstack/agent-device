import path from 'node:path';
import { hostHomeDirectory } from '@agent-device/host-kit/host-file';
import { findProjectRoot } from '@agent-device/host-kit/version';
import { runAppleToolCommand } from '../core/tool-provider.ts';
import { createNativeBuildDeadline } from '../native-build/deadline.ts';
import { nativeBuildError } from '../native-build/errors.ts';
import { createNativeBuildHost } from '../native-build/host.ts';
import {
  COLD_TOOLCHAIN_PROBE_TIMEOUT_MS,
  readHostToolchainIdentity,
} from '../native-build/toolchain-identity.ts';
import {
  ensureNativeBuildCacheEntry,
  execNativeBuildClang,
  fingerprintNativeBuildSource,
} from '../native-build/cache.ts';

const BUILD_MS = 30_000;

export function displayCompileArgs(root: string, binary: string) {
  return [
    '--sdk',
    'macosx',
    'clang',
    '-O3',
    '-fobjc-arc',
    '-Wall',
    '-Wextra',
    '-framework',
    'Foundation',
    '-framework',
    'IOSurface',
    '-lz',
    path.join(root, 'Display.m'),
    '-o',
    binary,
  ];
}

export async function buildDisplayReader(developerDir: string, signal: AbortSignal) {
  const host = createNativeBuildHost((cmd, args, options) =>
    runAppleToolCommand(cmd, args, { ...options, envOverrides: { DEVELOPER_DIR: developerDir } }),
  );
  const deadline = createNativeBuildDeadline(COLD_TOOLCHAIN_PROBE_TIMEOUT_MS + BUILD_MS, signal);
  const root = path.join(findProjectRoot(), 'apple', 'simulator-framebuffer');
  const sourceHash = await fingerprintNativeBuildSource(
    host,
    root,
    ['Display.m', 'Pixels.h'],
    deadline,
  );
  const toolchain = await readHostToolchainIdentity(host, deadline);
  const entry = await ensureNativeBuildCacheEntry({
    host,
    deadline,
    cacheRoot: path.join(hostHomeDirectory(), '.agent-device', 'simulator-framebuffer'),
    lockDescription: 'iOS Simulator display reader cache',
    binaryFilename: 'simulator-display',
    keyInputs: { sourceHash, developerDir, toolchain, compileArgv: displayCompileArgs('', '') },
    build: async (outputPath) => {
      const result = await execNativeBuildClang({
        host,
        deadline,
        argv: displayCompileArgs(root, outputPath),
        budgetMs: BUILD_MS,
        label: 'simulator display reader',
      });
      if (result.exitCode !== 0 || !host.exists(outputPath)) {
        throw nativeBuildError('unsupported', 'simulator-display-build-failed');
      }
    },
  });
  return entry.path;
}
