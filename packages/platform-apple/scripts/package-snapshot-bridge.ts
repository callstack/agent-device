import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fingerprintNativeBuildSource, sha256NativeBuildFile } from '../src/native-build/cache.ts';
import { SNAPSHOT_BRIDGE_SOURCE_FILENAMES } from '../src/snapshot-source/cache-identity.ts';
import { buildSnapshotBridgeCompileArgv } from '../src/snapshot-source/compile-arguments.ts';
import { createSnapshotSourceDeadline } from '../src/snapshot-source/deadline.ts';
import {
  PACKAGED_BRIDGE_ARCHITECTURES,
  PACKAGED_BRIDGE_DIRECTORY,
  PACKAGED_BRIDGE_FILENAME,
  PACKAGED_BRIDGE_MANIFEST,
  PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS,
  type PackagedSnapshotBridgeManifest,
} from '../src/snapshot-source/prebuilt.ts';
import {
  SNAPSHOT_SOURCE_PROTOCOL_VERSION,
  SNAPSHOT_SOURCE_VERSION,
} from '../src/snapshot-source/protocol.ts';

const NATIVE_TOOL_TIMEOUT_MS = 120_000;

const projectRoot = path.resolve(import.meta.dirname, '../../..');
const sourceRoot = path.join(projectRoot, 'apple', 'snapshot-bridge');
const outputRoot = path.join(projectRoot, PACKAGED_BRIDGE_DIRECTORY);
await mkdir(path.dirname(outputRoot), { recursive: true });
const staging = await mkdtemp(path.join(path.dirname(outputRoot), '.snapshot-bridge-'));

try {
  const binaryPath = path.join(staging, PACKAGED_BRIDGE_FILENAME);
  const slices = PACKAGED_BRIDGE_ARCHITECTURES.map((architecture) => {
    const outputPath = path.join(staging, architecture);
    run('xcrun', buildSnapshotBridgeCompileArgv({ architecture, sourceRoot, outputPath }));
    return outputPath;
  });
  run('xcrun', ['lipo', '-create', ...slices, '-output', binaryPath]);
  assert.deepEqual(
    toolOutput('xcrun', ['lipo', '-archs', binaryPath]).split(/\s+/).sort(),
    [...PACKAGED_BRIDGE_ARCHITECTURES].sort(),
  );
  run('codesign', ['--force', '--sign', '-', binaryPath]);
  run('codesign', ['--verify', '--strict', '--all-architectures', binaryPath]);
  await chmod(binaryPath, 0o755);
  for (const slice of slices) await rm(slice);

  const host = { exists: existsSync, readBinary: readFile };
  const manifest: PackagedSnapshotBridgeManifest = {
    protocolVersion: SNAPSHOT_SOURCE_PROTOCOL_VERSION,
    sourceVersion: SNAPSHOT_SOURCE_VERSION,
    sourceHash: await fingerprintNativeBuildSource(
      host,
      sourceRoot,
      SNAPSHOT_BRIDGE_SOURCE_FILENAMES,
      createSnapshotSourceDeadline(PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS, undefined),
    ),
    binarySha256: await sha256NativeBuildFile(host, binaryPath),
    architectures: PACKAGED_BRIDGE_ARCHITECTURES,
    build: {
      xcode: toolOutput('xcodebuild', ['-version']),
      sdkVersion: toolOutput('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version']),
      sdkBuild: toolOutput('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-build-version']),
      macosBuild: toolOutput('sw_vers', ['-buildVersion']),
    },
  };
  await writeFile(
    path.join(staging, PACKAGED_BRIDGE_MANIFEST),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await rm(outputRoot, { recursive: true, force: true });
  await rename(staging, outputRoot);
} finally {
  await rm(staging, { recursive: true, force: true });
}

function run(command: string, args: readonly string[]): void {
  execFileSync(command, args, { stdio: 'inherit', timeout: NATIVE_TOOL_TIMEOUT_MS });
}

function toolOutput(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: 'utf8', timeout: NATIVE_TOOL_TIMEOUT_MS }).trim();
}
