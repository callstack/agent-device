import path from 'node:path';
import { resolveSelectedDeveloperDir } from '@agent-device/apple-runner';
import { commandDeveloperDir } from '@agent-device/host-kit/command';
import { hostFileStatSync, hostHomeDirectory } from '@agent-device/host-kit/host-file';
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

function displayCompileArgs(root: string, binary: string) {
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

export function selectedDisplayToolchain() {
  const developerDir = resolveSelectedDeveloperDir(commandDeveloperDir());
  const { dev, ino, mtimeMs } = hostFileStatSync(path.join(developerDir, '..', 'version.plist'));
  return { developerDir, key: JSON.stringify([developerDir, dev, ino, Math.trunc(mtimeMs)]) };
}

export type DisplayToolchain = ReturnType<typeof selectedDisplayToolchain>;

export function verifyDisplayToolchain(selection: DisplayToolchain) {
  if (selectedDisplayToolchain().key !== selection.key) {
    throw nativeBuildError('unsupported', 'simulator-display-toolchain-changed');
  }
}

export function simulatorBuildHost({ developerDir }: DisplayToolchain) {
  return createNativeBuildHost((cmd, args, options) =>
    runAppleToolCommand(cmd, args, { ...options, envOverrides: { DEVELOPER_DIR: developerDir } }),
  );
}
export async function buildDisplayReader(selection: DisplayToolchain, signal: AbortSignal) {
  const host = simulatorBuildHost(selection);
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
    keyInputs: {
      sourceHash,
      selection: selection.key,
      toolchain,
      compileArgv: displayCompileArgs('', ''),
    },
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
      verifyDisplayToolchain(selection);
    },
  });
  return entry.path;
}
