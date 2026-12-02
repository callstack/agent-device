import { createHash } from 'node:crypto';
import path from 'node:path';
import { fingerprintNativeBuildSource } from '../native-build/cache.ts';
import { SNAPSHOT_BRIDGE_SOURCE_FILENAMES } from './cache-identity.ts';
import { remainingSnapshotSourceMs, type SnapshotSourceDeadline } from './deadline.ts';
import { asSnapshotSourceError, snapshotSourceError } from './errors.ts';
import { SNAPSHOT_SOURCE_PROTOCOL_VERSION, SNAPSHOT_SOURCE_VERSION } from './protocol.ts';
import type { SnapshotSourceBridgeBinary, SnapshotSourceHost } from './types.ts';

export const PACKAGED_BRIDGE_DIRECTORY = path.join('dist', 'apple', 'snapshot-bridge');
export const PACKAGED_BRIDGE_FILENAME = 'snapshot-bridge';
export const PACKAGED_BRIDGE_MANIFEST = 'manifest.json';
export const PACKAGED_BRIDGE_ARCHITECTURES = ['arm64', 'x86_64'] as const;
export const PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS = 5_000;

export type PackagedSnapshotBridgeManifest = Readonly<{
  protocolVersion: number;
  sourceVersion: string;
  sourceHash: string;
  binarySha256: string;
  architectures: readonly (typeof PACKAGED_BRIDGE_ARCHITECTURES)[number][];
  build: Readonly<{ xcode: string; sdkVersion: string; sdkBuild: string; macosBuild: string }>;
}>;

const SHA256 = /^[0-9a-f]{64}$/;
type ArtifactHost = Pick<
  SnapshotSourceHost,
  'exists' | 'stat' | 'access' | 'readText' | 'readBinary'
>;

/** Changes when an installed executable or its manifest is replaced or modified. */
export async function readPackagedSnapshotBridgeGeneration(
  host: Pick<ArtifactHost, 'stat'>,
  projectRoot: string,
  deadline: SnapshotSourceDeadline,
): Promise<string> {
  const members = await Promise.all(
    [PACKAGED_BRIDGE_FILENAME, PACKAGED_BRIDGE_MANIFEST].map(async (name) => {
      const filePath = path.join(projectRoot, PACKAGED_BRIDGE_DIRECTORY, name);
      const stat = await artifactOperation(filePath, deadline, () => statIfPresent(host, filePath));
      return stat && [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.mode, stat.size];
    }),
  );
  return JSON.stringify([projectRoot, ...members]);
}

export async function readPackagedSnapshotBridge(input: {
  host: ArtifactHost;
  projectRoot: string;
  deadline: SnapshotSourceDeadline;
}): Promise<SnapshotSourceBridgeBinary & { bytes: Buffer }> {
  const { host, projectRoot, deadline } = input;
  const directory = path.join(projectRoot, PACKAGED_BRIDGE_DIRECTORY);
  const binaryPath = path.join(directory, PACKAGED_BRIDGE_FILENAME);
  const manifestPath = path.join(directory, PACKAGED_BRIDGE_MANIFEST);
  const [binaryStat, manifestStat] = await Promise.all([
    artifactOperation(binaryPath, deadline, () => statIfPresent(host, binaryPath)),
    artifactOperation(manifestPath, deadline, () => statIfPresent(host, manifestPath)),
  ]);
  if (!binaryStat && !manifestStat) {
    throw snapshotSourceError('unsupported', 'packaged-bridge-missing', { directory });
  }
  if (!binaryStat || !manifestStat) {
    throw snapshotSourceError('unsupported', 'packaged-bridge-incomplete', {
      filePath: binaryStat ? manifestPath : binaryPath,
    });
  }
  if (!binaryStat.isFile() || !manifestStat.isFile()) {
    throw snapshotSourceError('unsupported', 'packaged-bridge-file-invalid', {
      filePath: binaryStat.isFile() ? manifestPath : binaryPath,
    });
  }
  if ((binaryStat.mode & 0o111) === 0) {
    throw snapshotSourceError('unsupported', 'packaged-bridge-not-executable', { binaryPath });
  }

  await artifactOperation(binaryPath, deadline, async () => {
    try {
      await host.access(binaryPath, 'execute');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EACCES') {
        throw snapshotSourceError(
          'unsupported',
          'packaged-bridge-not-executable',
          { binaryPath },
          error,
        );
      }
      throw error;
    }
  });

  const manifestText = await artifactOperation(manifestPath, deadline, () =>
    host.readText(manifestPath, { signal: deadline.signal }),
  );
  const manifest = parseManifest(manifestText, manifestPath);
  const sourceRoot = path.join(projectRoot, 'apple', 'snapshot-bridge');
  const sourceHash = await artifactOperation(sourceRoot, deadline, () =>
    fingerprintNativeBuildSource(
      {
        exists: host.exists,
        readBinary: (filePath) => host.readBinary(filePath, { signal: deadline.signal }),
      },
      sourceRoot,
      SNAPSHOT_BRIDGE_SOURCE_FILENAMES,
      deadline,
    ),
  );
  if (
    manifest.protocolVersion !== SNAPSHOT_SOURCE_PROTOCOL_VERSION ||
    manifest.sourceVersion !== SNAPSHOT_SOURCE_VERSION ||
    manifest.sourceHash !== sourceHash
  ) {
    throw snapshotSourceError('unsupported', 'packaged-bridge-identity-mismatch', { manifestPath });
  }

  const bytes = await artifactOperation(binaryPath, deadline, () =>
    host.readBinary(binaryPath, { signal: deadline.signal }),
  );
  const binarySha256 = createHash('sha256').update(bytes).digest('hex');
  if (binarySha256 !== manifest.binarySha256) {
    throw snapshotSourceError('unsupported', 'packaged-bridge-checksum-mismatch', { binaryPath });
  }
  return { path: binaryPath, binarySha256, bytes };
}

function parseManifest(text: string, manifestPath: string): PackagedSnapshotBridgeManifest {
  let manifest: Partial<PackagedSnapshotBridgeManifest> | null;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw snapshotSourceError(
      'unsupported',
      'packaged-bridge-manifest-invalid',
      { manifestPath },
      error,
    );
  }
  if (
    !manifest ||
    typeof manifest.protocolVersion !== 'number' ||
    !Number.isSafeInteger(manifest.protocolVersion) ||
    manifest.protocolVersion < 1 ||
    !nonEmptyString(manifest.sourceVersion) ||
    typeof manifest.sourceHash !== 'string' ||
    !SHA256.test(manifest.sourceHash) ||
    typeof manifest.binarySha256 !== 'string' ||
    !SHA256.test(manifest.binarySha256) ||
    !Array.isArray(manifest.architectures) ||
    manifest.architectures.length !== PACKAGED_BRIDGE_ARCHITECTURES.length ||
    !PACKAGED_BRIDGE_ARCHITECTURES.every((arch) => manifest.architectures?.includes(arch)) ||
    !manifest.build ||
    !nonEmptyString(manifest.build.xcode) ||
    !nonEmptyString(manifest.build.sdkVersion) ||
    !nonEmptyString(manifest.build.sdkBuild) ||
    !nonEmptyString(manifest.build.macosBuild)
  ) {
    throw snapshotSourceError('unsupported', 'packaged-bridge-manifest-invalid', { manifestPath });
  }
  return manifest as PackagedSnapshotBridgeManifest;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

async function statIfPresent(host: Pick<ArtifactHost, 'stat'>, filePath: string) {
  try {
    return await host.stat(filePath);
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  }
}

async function artifactOperation<T>(
  filePath: string,
  deadline: SnapshotSourceDeadline,
  operation: () => Promise<T>,
): Promise<T> {
  remainingSnapshotSourceMs(deadline, 'packaged-bridge-deadline');
  let value: T;
  try {
    value = await operation();
  } catch (error) {
    if (deadline.signal?.aborted) throw snapshotSourceError('cancelled', 'abort-signal', {}, error);
    const failure = asSnapshotSourceError(error);
    if (failure.failureKind === 'timeout') {
      throw snapshotSourceError('timeout', 'packaged-bridge-deadline', { filePath }, error);
    }
    if (failure.failureCode === 'native-source-missing') {
      throw snapshotSourceError(
        'unsupported',
        'packaged-bridge-incomplete',
        { filePath: failure.details?.filePath ?? filePath },
        error,
      );
    }
    if (failure.failureKind !== 'transport-failure') throw failure;
    throw snapshotSourceError(
      'unsupported',
      'packaged-bridge-file-unreadable',
      { filePath },
      error,
    );
  }
  remainingSnapshotSourceMs(deadline, 'packaged-bridge-deadline');
  return value;
}
