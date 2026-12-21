import path from 'node:path';
import type {
  DebugCrashArtifact,
  DebugCrashCategory,
  DebugCrashesOptions,
  DebugCrashesResult,
  DebugCrashesSource,
} from '@agent-device/contracts/observability';
import { execFailureDetails } from '@agent-device/host-kit/command';
import {
  copyHostFile,
  ensureHostDirectory,
  hostFileStat,
  readHostDirectory,
} from '@agent-device/host-kit/host-file';
import { AppError } from '@agent-device/kernel/errors';
import { IOS_DEVICECTL_TIMEOUT_MS } from './config.ts';
import {
  IOS_DEVICECTL_DEFAULT_HINT,
  resolveIosDevicectlHint,
  runIosDevicectl,
  runIosDevicectlJsonRequest,
} from './devicectl.ts';

const DEFAULT_CRASH_LIMIT = 20;
const MAX_CRASH_LIMIT = 200;
const RETIRED_SUBDIRECTORY = 'Retired';
const CRASH_LOG_DOMAIN = 'systemCrashLogs';
const SUPPORTED_CRASH_PLATFORMS = new Set(['ios', 'apple', 'macos']);
const NON_CRASH_DIAGNOSTIC_PREFIXES = [
  'analytics-',
  'awd-',
  'coretime-',
  'differentialprivacy-',
  'generallog-',
  'log-aggregated-',
  'resetcounter-',
  'sirisearchfeedback-',
  'siriservice-',
  'stacks+',
  'stacks-',
  'sysdiagnose',
  'thermalmonitor-',
] as const;
const NON_CRASH_RESOURCE_MARKERS = [
  '.diskwrites_resource-',
  '.io_resource-',
  '.memory_resource-',
  '.wakeups_resource-',
] as const;

type DevicectlFileEntry = {
  name?: unknown;
  relativePath?: unknown;
  isDirectory?: unknown;
  resources?: { isDirectory?: unknown; isRegularFile?: unknown; size?: unknown };
  metadata?: { lastModDate?: unknown; size?: unknown };
};

export type ParsedCrashFileList = { artifacts: DebugCrashArtifact[]; skippedUnsafeCount: number };

export type PullCrashArtifactsOptions = DebugCrashesOptions & {
  cwd: string;
  homeDir?: string;
  reportsDir?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export function isSafeRelativeCrashPath(relativePath: string): boolean {
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')) return false;
  if (path.posix.isAbsolute(relativePath)) return false;
  return relativePath.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

export function classifyCrashArtifact(fileName: string): DebugCrashCategory | null {
  const lower = fileName.toLowerCase();
  if (!lower.endsWith('.ips') && !lower.endsWith('.crash')) return null;
  if (lower.startsWith('jetsamevent-')) return 'jetsam';
  if (lower.includes('.cpu_resource-')) return 'cpu';
  if (NON_CRASH_DIAGNOSTIC_PREFIXES.some((prefix) => lower.startsWith(prefix))) return null;
  if (NON_CRASH_RESOURCE_MARKERS.some((marker) => lower.includes(marker))) return null;
  return 'crash';
}

function parseDevicectlCrashEntry(
  raw: unknown,
): { kind: 'skip' } | { kind: 'unsafe' } | { kind: 'artifact'; artifact: DebugCrashArtifact } {
  if (!raw || typeof raw !== 'object') return { kind: 'skip' };
  const entry = raw as DevicectlFileEntry;
  if (
    entry.isDirectory === true ||
    entry.resources?.isDirectory === true ||
    entry.resources?.isRegularFile === false
  ) {
    return { kind: 'skip' };
  }
  const relativePath = readDevicectlRelativePath(entry);
  if (!relativePath) return { kind: 'skip' };
  const category = classifyCrashArtifact(path.posix.basename(relativePath.replaceAll('\\', '/')));
  if (!category) return { kind: 'skip' };
  if (!isSafeRelativeCrashPath(relativePath)) return { kind: 'unsafe' };
  return {
    kind: 'artifact',
    artifact: buildDevicectlArtifact(entry, relativePath, category),
  };
}

function readDevicectlRelativePath(entry: DevicectlFileEntry): string | undefined {
  if (typeof entry.relativePath === 'string' && entry.relativePath.length > 0) {
    return entry.relativePath;
  }
  return typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : undefined;
}

function buildDevicectlArtifact(
  entry: DevicectlFileEntry,
  relativePath: string,
  category: DebugCrashCategory,
): DebugCrashArtifact {
  const rawDate = entry.metadata?.lastModDate;
  const modifiedAt =
    typeof rawDate === 'string' && Number.isFinite(Date.parse(rawDate)) ? rawDate : undefined;
  const rawSize = entry.metadata?.size ?? entry.resources?.size;
  const sizeBytes =
    typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : undefined;
  return {
    name: path.posix.basename(relativePath),
    relativePath,
    source: 'device',
    category,
    ...(modifiedAt ? { modifiedAt } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

export function parseDevicectlCrashFilesPayload(payload: unknown): ParsedCrashFileList {
  const files = (payload as { result?: { files?: unknown } } | null | undefined)?.result?.files;
  if (!Array.isArray(files)) {
    throw new AppError('COMMAND_FAILED', 'Unsupported iOS device crash log listing payload', {
      hint: 'devicectl device info files did not return a result.files array.',
    });
  }

  const artifacts: DebugCrashArtifact[] = [];
  let skippedUnsafeCount = 0;

  for (const raw of files) {
    const parsed = parseDevicectlCrashEntry(raw);
    if (parsed.kind === 'unsafe') {
      skippedUnsafeCount += 1;
    } else if (parsed.kind === 'artifact') {
      artifacts.push(parsed.artifact);
    }
  }

  return { artifacts: sortCrashArtifacts(artifacts), skippedUnsafeCount };
}

function sortCrashArtifacts(artifacts: readonly DebugCrashArtifact[]): DebugCrashArtifact[] {
  return [...artifacts].sort((left, right) => {
    const leftMs = left.modifiedAt ? Date.parse(left.modifiedAt) : Number.NaN;
    const rightMs = right.modifiedAt ? Date.parse(right.modifiedAt) : Number.NaN;
    if (Number.isFinite(leftMs) || Number.isFinite(rightMs)) {
      if (!Number.isFinite(leftMs)) return 1;
      if (!Number.isFinite(rightMs)) return -1;
      if (leftMs !== rightMs) return rightMs - leftMs;
    }
    return left.relativePath.localeCompare(right.relativePath);
  });
}

function filterCrashArtifacts(
  artifacts: readonly DebugCrashArtifact[],
  options: { match?: string; includeJetsam?: boolean; sinceMs?: number; limit: number },
): { matchedCount: number; selected: DebugCrashArtifact[] } {
  const includeJetsam = options.includeJetsam === true;
  const matchesName = options.match ? compileMatchPredicate(options.match) : undefined;
  const matched = artifacts.filter((artifact) => {
    if (!includeJetsam && artifact.category !== 'crash') return false;
    if (options.sinceMs !== undefined) {
      const modifiedMs = artifact.modifiedAt ? Date.parse(artifact.modifiedAt) : Number.NaN;
      if (!Number.isFinite(modifiedMs) || modifiedMs < options.sinceMs) return false;
    }
    return !matchesName || matchesName(artifact.name);
  });
  return { matchedCount: matched.length, selected: matched.slice(0, options.limit) };
}

async function listPhysicalDeviceCrashFiles(
  deviceId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ParsedCrashFileList> {
  const outcome = await runIosDevicectlJsonRequest({
    jsonPrefix: 'agent-device-ios-crashes',
    args: [
      'devicectl',
      'device',
      'info',
      'files',
      '--device',
      deviceId,
      '--domain-type',
      CRASH_LOG_DOMAIN,
      '--recurse',
    ],
    timeoutMs: options.timeoutMs ?? IOS_DEVICECTL_TIMEOUT_MS,
    signal: options.signal,
  });
  if (!outcome.ok) {
    if (outcome.reason === 'command-failed') {
      const { stdout, stderr } = outcome.result;
      const combined = `${stdout}\n${stderr}`.toLowerCase();
      const notFoundHint =
        combined.includes('unable to find a device') || combined.includes('no device')
          ? 'CoreDevice did not find that physical device. If you passed a simulator UDID or name, omit --udid/--device (simulator reports are read from ~/Library/Logs/DiagnosticReports) or pass source: "simulator".'
          : undefined;
      throw new AppError(
        'COMMAND_FAILED',
        'Failed to list crash logs on iOS device',
        execFailureDetails(outcome.result, {
          cmd: 'xcrun',
          args: outcome.args,
          stdout,
          stderr,
          deviceId,
          hint:
            resolveIosDevicectlHint(stdout, stderr) ?? notFoundHint ?? IOS_DEVICECTL_DEFAULT_HINT,
        }),
      );
    }
    throw new AppError('COMMAND_FAILED', 'Failed to parse iOS device crash log listing', {
      deviceId,
      cause: outcome.cause,
    });
  }
  return parseDevicectlCrashFilesPayload(outcome.payload);
}

async function copyPhysicalDeviceCrashFile(
  deviceId: string,
  relativePath: string,
  destinationPath: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  if (!isSafeRelativeCrashPath(relativePath)) {
    throw new AppError('INVALID_ARGS', `Unsafe crash log path: ${relativePath}`, { relativePath });
  }
  await ensureHostDirectory(path.dirname(destinationPath));
  await runIosDevicectl(
    [
      'device',
      'copy',
      'from',
      '--device',
      deviceId,
      '--domain-type',
      CRASH_LOG_DOMAIN,
      '--source',
      relativePath,
      '--destination',
      destinationPath,
    ],
    { action: `copy crash log ${relativePath}`, deviceId },
    { timeoutMs: options.timeoutMs ?? IOS_DEVICECTL_TIMEOUT_MS, signal: options.signal },
  );
}

async function listSimulatorCrashFiles(reportsDir: string): Promise<ParsedCrashFileList> {
  const artifacts: DebugCrashArtifact[] = [];
  await collectSimulatorDirectory(reportsDir, '', artifacts);
  await collectSimulatorDirectory(
    path.join(reportsDir, RETIRED_SUBDIRECTORY),
    `${RETIRED_SUBDIRECTORY}/`,
    artifacts,
  );
  return { artifacts: sortCrashArtifacts(artifacts), skippedUnsafeCount: 0 };
}

function validateAndResolveCrashPull(options: PullCrashArtifactsOptions): {
  sinceMs?: number;
  limit: number;
  deviceId?: string;
  source: DebugCrashesSource;
  reportsDir?: string;
  outDir?: string;
} {
  if (options.action !== undefined && options.action !== 'crashes') {
    throw new AppError('INVALID_ARGS', 'debug crashes supports only the crashes workflow.');
  }
  if (
    options.platform !== undefined &&
    !SUPPORTED_CRASH_PLATFORMS.has(options.platform.toLowerCase())
  ) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `debug crashes supports only Apple platforms (got --platform ${options.platform}).`,
      { platform: options.platform },
    );
  }
  const sinceMs = parseSinceOption(options.since);
  const limit = resolveLimit(options.limit);
  const deviceId = options.udid ?? options.device;
  const source: DebugCrashesSource = options.source ?? (deviceId ? 'device' : 'simulator');
  if (source === 'device' && !deviceId) {
    throw new AppError(
      'INVALID_ARGS',
      'Pulling crash logs from a physical iOS device requires --udid or --device.',
    );
  }
  const reportsDir = source === 'simulator' ? resolveSimulatorReportsDir(options) : undefined;
  const outDir = options.out ? path.resolve(options.cwd, options.out) : undefined;
  return { sinceMs, limit, deviceId, source, reportsDir, outDir };
}

function formatCrashPullSummary(
  outDir: string | undefined,
  pulledCount: number,
  matchedCount: number,
  shownCount: number,
): string {
  const noun = `crash report${(outDir ? pulledCount : matchedCount) === 1 ? '' : 's'}`;
  if (outDir) return `Pulled ${pulledCount} ${noun} -> ${outDir}`;
  const suffix = shownCount < matchedCount ? ` (showing ${shownCount})` : '';
  return `Found ${matchedCount} matching ${noun}${suffix}`;
}

function formatUnsafeSkipWarnings(skippedUnsafeCount: number): string[] | undefined {
  if (skippedUnsafeCount <= 0) return undefined;
  const suffix = skippedUnsafeCount === 1 ? 'y' : 'ies';
  return [`Skipped ${skippedUnsafeCount} crash log entr${suffix} with unsafe relative paths.`];
}

export async function pullCrashArtifacts(
  options: PullCrashArtifactsOptions,
): Promise<DebugCrashesResult> {
  const { sinceMs, limit, deviceId, source, reportsDir, outDir } =
    validateAndResolveCrashPull(options);
  const listed =
    source === 'device'
      ? await listPhysicalDeviceCrashFiles(deviceId!, options)
      : await listSimulatorCrashFiles(reportsDir!);
  const { matchedCount, selected } = filterCrashArtifacts(listed.artifacts, {
    match: options.match,
    includeJetsam: options.includeJetsam,
    sinceMs,
    limit,
  });
  const artifacts = outDir
    ? await materializeCrashArtifacts(selected, { source, deviceId, reportsDir, outDir, options })
    : selected;
  const pulledCount = outDir ? artifacts.length : 0;
  const warnings = formatUnsafeSkipWarnings(listed.skippedUnsafeCount);
  const message = formatCrashPullSummary(outDir, pulledCount, matchedCount, artifacts.length);

  return {
    kind: 'debugCrashes',
    platform: 'apple',
    source,
    ...(source === 'device' ? { deviceId } : {}),
    ...(outDir ? { outDir } : {}),
    matchedCount,
    pulledCount,
    artifacts,
    ...(warnings ? { warnings } : {}),
    message,
  };
}

async function materializeCrashArtifacts(
  selected: readonly DebugCrashArtifact[],
  context: {
    source: DebugCrashesSource;
    deviceId?: string;
    reportsDir?: string;
    outDir: string;
    options: PullCrashArtifactsOptions;
  },
): Promise<DebugCrashArtifact[]> {
  await ensureHostDirectory(context.outDir);
  const pulled: DebugCrashArtifact[] = [];
  for (const artifact of selected) {
    const destinationPath = resolveSafeDestinationPath(context.outDir, artifact.relativePath);
    if (context.source === 'device') {
      await copyPhysicalDeviceCrashFile(
        context.deviceId!,
        artifact.relativePath,
        destinationPath,
        context.options,
      );
    } else {
      const sourcePath = resolveSafeDestinationPath(context.reportsDir!, artifact.relativePath);
      if (path.resolve(sourcePath) !== path.resolve(destinationPath)) {
        await ensureHostDirectory(path.dirname(destinationPath));
        await copyHostFile(sourcePath, destinationPath);
      }
    }
    pulled.push({ ...artifact, localPath: destinationPath });
  }
  return pulled;
}

function resolveSimulatorReportsDir(options: { homeDir?: string; reportsDir?: string }): string {
  if (options.reportsDir) return options.reportsDir;
  if (!options.homeDir) {
    throw new AppError(
      'COMMAND_FAILED',
      'Cannot locate simulator DiagnosticReports because HOME is not set.',
    );
  }
  return path.join(options.homeDir, 'Library', 'Logs', 'DiagnosticReports');
}

async function collectSimulatorDirectory(
  directoryPath: string,
  prefix: string,
  out: DebugCrashArtifact[],
): Promise<void> {
  const entries = await readHostDirectory(directoryPath, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    },
  );
  if (!entries) return;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const category = classifyCrashArtifact(entry.name);
    const relativePath = `${prefix}${entry.name}`;
    if (!category || !isSafeRelativeCrashPath(relativePath)) continue;
    const stats = await hostFileStat(path.join(directoryPath, entry.name)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      },
    );
    if (!stats) continue;
    out.push({
      name: entry.name,
      relativePath,
      source: 'simulator',
      category,
      modifiedAt: stats.mtime.toISOString(),
      sizeBytes: stats.size,
    });
  }
}

function resolveSafeDestinationPath(rootDir: string, relativePath: string): string {
  if (!isSafeRelativeCrashPath(relativePath)) {
    throw new AppError('INVALID_ARGS', `Unsafe crash log path: ${relativePath}`, { relativePath });
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, ...relativePath.split('/'));
  if (!resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new AppError('INVALID_ARGS', `Crash log path escapes target directory: ${relativePath}`, {
      relativePath,
    });
  }
  return resolvedTarget;
}

function parseSinceOption(since: string | undefined): number | undefined {
  if (since === undefined) return undefined;
  const parsed = Date.parse(since);
  if (!Number.isFinite(parsed)) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid --since timestamp: ${since}. Expected an ISO-8601 date or timestamp.`,
    );
  }
  return parsed;
}

function resolveLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_CRASH_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CRASH_LIMIT) {
    throw new AppError(
      'INVALID_ARGS',
      `--limit must be an integer between 1 and ${MAX_CRASH_LIMIT}.`,
    );
  }
  return limit;
}

function compileMatchPredicate(pattern: string): (fileName: string) => boolean {
  try {
    const regex = new RegExp(pattern, 'i');
    return (fileName) => regex.test(fileName);
  } catch {
    const needle = pattern.toLowerCase();
    return (fileName) => fileName.toLowerCase().includes(needle);
  }
}
