import fs from 'node:fs';
import path from 'node:path';
import { summarizeDebugCrashPull } from '@agent-device/contracts/debug-crash-summary';
import type { DebugCrashOutcome } from '@agent-device/contracts/observability';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import type { DaemonArtifact } from '@agent-device/kernel/contracts';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

export function applyDebugCrashReportPaths(
  data: Record<string, unknown>,
  req: DaemonWireRequest,
  materializedByRelativePath: ReadonlyMap<string, string>,
  error?: unknown,
): void {
  if (req.command !== 'debug_crashes') return;
  if (!Array.isArray(data.reports)) return;
  const outDir = req.meta?.clientArtifactPaths?.outDir?.trim()
    ? req.meta.clientArtifactPaths.outDir
    : undefined;
  const reports = data.reports
    .filter(
      (entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object',
    )
    .map(({ localPath: _daemonLocalPath, ...report }) => {
      const localPath =
        typeof report.relativePath === 'string'
          ? materializedByRelativePath.get(report.relativePath)
          : undefined;
      return outDir ? { ...report, ...deliveredOutcome(report, localPath) } : report;
    });
  data.reports = reports;
  if (!outDir) return;
  const warnings = Array.isArray(data.warnings) ? data.warnings : [];
  Object.assign(data, { outDir }, summarizeDebugCrashPull(reports, { outDir, warnings, error }));
}

/** Only a saved report is `pulled`; one the daemon did not copy keeps its own outcome. */
function deliveredOutcome(
  report: Record<string, unknown>,
  localPath: string | undefined,
): DebugCrashOutcome | undefined {
  if (localPath) return { outcome: 'pulled', localPath };
  if (report.outcome === 'failed' || report.outcome === 'not-attempted') return undefined;
  return { outcome: 'failed', reason: 'not-delivered' };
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
