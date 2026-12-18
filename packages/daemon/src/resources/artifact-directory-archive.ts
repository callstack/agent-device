import fs from 'node:fs';
import { AppError } from '@agent-device/kernel/errors';
import { packGzipTar, type PackedGzipTar } from '@agent-device/host-kit/gzip-tar';

export type DirectoryArchive = {
  archivePath: string;
  cleanup(): void;
  fileName: string;
  sizeBytes: number;
};

/** Packs a directory artifact. An abort fails with its reason, and a failure leaves no archive. */
export async function packDirectoryArchive(params: {
  artifactPath: string;
  sourceName: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<DirectoryArchive> {
  const { artifactPath, sourceName, env, signal, timeoutMs } = params;
  let packed: PackedGzipTar | undefined;
  try {
    const fileName = archiveFilename(sourceName);
    packed = await packGzipTar(artifactPath, { env, signal, timeoutMs, fileName });
    return {
      archivePath: packed.archivePath,
      cleanup: packed.cleanup,
      fileName,
      sizeBytes: fs.statSync(packed.archivePath).size,
    };
  } catch (error) {
    const failure = signal.aborted
      ? signal.reason
      : error instanceof AppError
        ? error
        : new AppError(
            'COMMAND_FAILED',
            `Failed to archive downloadable artifact: ${artifactPath}`,
            { artifactPath },
            error instanceof Error ? error : undefined,
          );
    packed?.cleanup();
    throw failure;
  }
}

function archiveFilename(fileName: string): string {
  const lowered = fileName.toLowerCase();
  if (lowered.endsWith('.tar.gz') || lowered.endsWith('.tgz')) return fileName;
  return `${fileName}.tar.gz`;
}
