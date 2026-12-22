import fs from 'node:fs';
import path from 'node:path';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import type { DaemonArtifact } from '@agent-device/kernel/contracts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

export function applyDebugCrashReportPaths(
  data: Record<string, unknown>,
  req: DaemonWireRequest,
  materializedByRelativePath: ReadonlyMap<string, string>,
): void {
  if (req.command !== 'debug_crashes') return;
  if (Array.isArray(data.reports)) {
    data.reports = data.reports.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const report = entry as Record<string, unknown>;
      const { localPath: _daemonLocalPath, ...rest } = report;
      const rel = typeof report.relativePath === 'string' ? report.relativePath : undefined;
      const localPath = rel ? materializedByRelativePath.get(rel) : undefined;
      return localPath ? { ...rest, localPath } : rest;
    });
  }
  const clientOutDir = req.meta?.clientArtifactPaths?.outDir;
  if (typeof clientOutDir === 'string' && clientOutDir.trim().length > 0) {
    data.outDir = clientOutDir;
    if (typeof data.pulledCount === 'number') {
      const noun = `crash report${data.pulledCount === 1 ? '' : 's'}`;
      data.message = `Pulled ${data.pulledCount} ${noun} -> ${clientOutDir}`;
    }
  }
}

export async function resolveDebugCrashArtifactPath(
  artifact: DaemonArtifact,
  req: DaemonWireRequest,
  host: HostEnvironment,
): Promise<string | undefined> {
  const rel = typeof artifact.fileName === 'string' ? artifact.fileName : '';
  if (!rel || rel.includes('\0') || rel.includes('\\') || path.posix.isAbsolute(rel)) return;
  const segments = rel.split('/');
  if (!segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..')) return;
  const requestedRoot = path.resolve(
    req.meta?.clientArtifactPaths?.outDir ?? req.meta?.cwd ?? host.cwd,
  );
  await fs.promises.mkdir(requestedRoot, { recursive: true });
  const realRoot = await fs.promises.realpath(requestedRoot);
  const currentDir = await ensureContainedDirectory(realRoot, segments.slice(0, -1));
  if (!currentDir) return undefined;
  const target = path.join(currentDir, segments.at(-1)!);
  return isWithinResolvedRoot(target, realRoot) ? target : undefined;
}

function isWithinResolvedRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function ensureContainedDirectory(
  realRoot: string,
  segments: string[],
): Promise<string | undefined> {
  let currentDir = realRoot;
  for (const segment of segments) {
    const nextDir = path.join(currentDir, segment);
    const stat = await lstatIfPresent(nextDir);
    if (stat === undefined) {
      await fs.promises.mkdir(nextDir);
      const createdReal = await fs.promises.realpath(nextDir);
      if (!isWithinResolvedRoot(createdReal, realRoot)) return undefined;
      currentDir = createdReal;
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    const resolvedNext = await fs.promises.realpath(nextDir);
    if (!isWithinResolvedRoot(resolvedNext, realRoot)) return undefined;
    currentDir = resolvedNext;
  }
  return currentDir;
}

async function lstatIfPresent(targetPath: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
