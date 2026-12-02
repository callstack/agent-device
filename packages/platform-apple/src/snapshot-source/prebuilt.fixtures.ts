import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fingerprintNativeBuildSource } from '../native-build/cache.ts';
import { SNAPSHOT_BRIDGE_SOURCE_FILENAMES } from './cache-identity.ts';
import { createSnapshotSourceDeadline } from './deadline.ts';
import {
  PACKAGED_BRIDGE_DIRECTORY,
  PACKAGED_BRIDGE_FILENAME,
  PACKAGED_BRIDGE_MANIFEST,
  PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS,
  type PackagedSnapshotBridgeManifest,
} from './prebuilt.ts';
import { SNAPSHOT_SOURCE_PROTOCOL_VERSION, SNAPSHOT_SOURCE_VERSION } from './protocol.ts';

export async function writePackagedBridgeFixture(root: string) {
  const sources = path.join(root, 'apple', 'snapshot-bridge');
  const packaged = path.join(root, PACKAGED_BRIDGE_DIRECTORY);
  await mkdir(sources, { recursive: true });
  await mkdir(packaged, { recursive: true });
  for (const name of SNAPSHOT_BRIDGE_SOURCE_FILENAMES) {
    await writeFile(path.join(sources, name), 'native source');
  }

  const bytes = 'signed binary fixture';
  const binaryPath = path.join(packaged, PACKAGED_BRIDGE_FILENAME);
  const manifestPath = path.join(packaged, PACKAGED_BRIDGE_MANIFEST);
  const manifest: PackagedSnapshotBridgeManifest = {
    protocolVersion: SNAPSHOT_SOURCE_PROTOCOL_VERSION,
    sourceVersion: SNAPSHOT_SOURCE_VERSION,
    sourceHash: await fingerprintNativeBuildSource(
      { exists: existsSync, readBinary: readFile },
      sources,
      SNAPSHOT_BRIDGE_SOURCE_FILENAMES,
      createSnapshotSourceDeadline(PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS, undefined),
    ),
    binarySha256: createHash('sha256').update(bytes).digest('hex'),
    architectures: ['arm64', 'x86_64'],
    build: { xcode: 'Xcode 26.2', sdkVersion: '26.2', sdkBuild: '23C51', macosBuild: '25C56' },
  };
  await writeFile(binaryPath, bytes, { mode: 0o755 });
  await writeFile(manifestPath, JSON.stringify(manifest));
  return { binaryPath, manifestPath, sources, manifest };
}
