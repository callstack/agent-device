import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from '@agent-device/kernel/errors';
import {
  extractArchiveSafely,
  archiveTypeFromPath,
  ArchiveBudget,
  hasGzipSignature,
  type SupportedArchiveType,
} from '@agent-device/host-kit/archive';

const MAX_INSTALL_SOURCE_SEARCH_DEPTH = 5;

type InstallableMatcher = (
  candidatePath: string,
  stat: { isFile(): boolean; isDirectory(): boolean },
) => boolean;

export type ResolvedInstallableCandidate = {
  /** The outermost archive the source arrived as. */
  archivePath?: string;
  /** The innermost archive, the one the installable was extracted from directly. */
  containingArchive?: { path: string; type: SupportedArchiveType };
  installablePath: string;
};

function resolvedCandidate(
  installablePath: string,
  params: Pick<ResolvedInstallableCandidate, 'archivePath' | 'containingArchive'>,
): ResolvedInstallableCandidate {
  return {
    archivePath: params.archivePath,
    ...(params.containingArchive ? { containingArchive: params.containingArchive } : {}),
    installablePath,
  };
}

export async function resolveInstallableCandidate(
  candidatePath: string,
  params: {
    archivePath: string | undefined;
    containingArchive?: ResolvedInstallableCandidate['containingArchive'];
    detectGzipTar?: boolean;
    isInstallablePath: InstallableMatcher;
    installableLabel: string;
    registerCleanup: (cleanup: () => Promise<void>) => void;
    budget: ArchiveBudget;
    archiveDepth: number;
    onArchiveAccepted?: (depth: number) => void;
    /** The shared materialization budget; extraction observes the same remaining deadline. */
    signal?: AbortSignal;
  },
): Promise<ResolvedInstallableCandidate> {
  params.signal?.throwIfAborted();
  const stat = await fs.stat(candidatePath).catch(() => null);
  if (!stat) throw new AppError('INVALID_ARGS', `App source not found: ${candidatePath}`);
  const archiveType = stat.isFile() ? archiveTypeFromPath(candidatePath) : undefined;
  if (
    params.detectGzipTar &&
    stat.isFile() &&
    archiveType !== 'tgz' &&
    (await hasGzipSignature(candidatePath, params.signal))
  ) {
    return await resolveExtractedArchive(candidatePath, params, 'tgz');
  }
  if (params.isInstallablePath(candidatePath, stat)) {
    return resolvedCandidate(candidatePath, params);
  }
  if (archiveType) return await resolveExtractedArchive(candidatePath, params, archiveType);
  if (stat.isDirectory()) {
    const installables = await collectMatchingPaths(candidatePath, params.isInstallablePath);
    if (installables.length === 1) {
      return resolvedCandidate(installables[0]!, params);
    }
    if (installables.length > 1) {
      throw new AppError(
        'INVALID_ARGS',
        `Found multiple ${params.installableLabel} candidates under ${candidatePath}: ${installables.join(', ')}`,
        { matches: installables },
      );
    }
    const archives = await collectMatchingPaths(candidatePath, (entryPath, entryStat) =>
      Boolean(entryStat.isFile() && isArchivePath(entryPath)),
    );
    if (archives.length === 1) {
      return await resolveExtractedArchive(archives[0]!, params);
    }
    if (archives.length > 1) {
      throw new AppError(
        'INVALID_ARGS',
        `Found multiple nested archives under ${candidatePath}; expected one ${params.installableLabel} source`,
        { matches: archives },
      );
    }
  }
  throw new AppError(
    'INVALID_ARGS',
    `Expected ${params.installableLabel} source, but got ${candidatePath}`,
  );
}

async function resolveExtractedArchive(
  archivePath: string,
  params: Parameters<typeof resolveInstallableCandidate>[1],
  type = archiveTypeFromPath(archivePath),
): ReturnType<typeof resolveInstallableCandidate> {
  if (!type) throw new AppError('INVALID_ARGS', `Unsupported archive: ${archivePath}`);
  const extracted = await extractArchive(
    archivePath,
    type,
    params.budget,
    params.archiveDepth + 1,
    params.signal,
  );
  params.onArchiveAccepted?.(params.archiveDepth + 1);
  params.registerCleanup(extracted.cleanup);
  return await resolveInstallableCandidate(extracted.outputPath, {
    ...params,
    archivePath: params.archivePath ?? archivePath,
    containingArchive: { path: archivePath, type },
    archiveDepth: params.archiveDepth + 1,
  });
}

async function extractArchive(
  archivePath: string,
  type: SupportedArchiveType,
  budget: ArchiveBudget,
  depth: number,
  signal?: AbortSignal,
): Promise<{ outputPath: string; cleanup: () => Promise<void> }> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-device-archive-'));
  const outputPath = path.join(tempDir, 'extracted');
  try {
    await extractArchiveSafely({
      archivePath,
      outputRoot: outputPath,
      type,
      budget,
      depth,
      signal,
    });
    return {
      outputPath,
      cleanup: async () => await fs.rm(tempDir, { recursive: true, force: true }),
    };
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

async function collectMatchingPaths(
  rootPath: string,
  matcher: InstallableMatcher,
): Promise<string[]> {
  const matches: string[] = [];
  const queue: Array<{ path: string; depth: number }> = [{ path: rootPath, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    const entries = await fs.readdir(current.path, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.name === '__MACOSX' || entry.name.startsWith('._')) continue;
      const entryPath = path.join(current.path, entry.name);
      if (matcher(entryPath, entry)) matches.push(entryPath);
      else if (entry.isDirectory() && current.depth < MAX_INSTALL_SOURCE_SEARCH_DEPTH) {
        queue.push({ path: entryPath, depth: current.depth + 1 });
      }
    }
  }
  return [...new Set(matches)];
}

function isArchivePath(candidatePath: string): boolean {
  return archiveTypeFromPath(candidatePath) !== undefined;
}
