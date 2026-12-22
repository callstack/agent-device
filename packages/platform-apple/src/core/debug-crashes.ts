import path from 'node:path';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type {
  DebugCrashArtifact,
  DebugCrashCategory,
  DebugCrashesResult,
  PullDebugCrashesRuntimeInput,
} from '@agent-device/contracts/observability';
import { ensureHostDirectory } from '@agent-device/host-kit/host-file';
import { AppError } from '@agent-device/kernel/errors';
import { IOS_DEVICECTL_TIMEOUT_MS } from './config.ts';
import { runIosDevicectl, runIosDevicectlJsonCommand } from './devicectl.ts';

const DEFAULT_CRASH_LIMIT = 20;
const MAX_CRASH_LIMIT = 200;
const CRASH_LOG_DOMAIN = 'systemCrashLogs';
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

type ParsedCrashFileList = { artifacts: DebugCrashArtifact[]; skippedUnsafeCount: number };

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
    if (parsed.kind === 'unsafe') skippedUnsafeCount += 1;
    else if (parsed.kind === 'artifact') artifacts.push(parsed.artifact);
  }

  return { artifacts: sortCrashArtifacts(artifacts), skippedUnsafeCount };
}

export async function pullPhysicalIosCrashArtifacts(
  device: DeviceInfo,
  input: PullDebugCrashesRuntimeInput,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<DebugCrashesResult> {
  const limit = resolveLimit(input.limit);
  const payload = await runIosDevicectlJsonCommand(device, {
    jsonPrefix: 'agent-device-ios-crashes',
    args: [
      'devicectl',
      'device',
      'info',
      'files',
      '--device',
      device.id,
      '--domain-type',
      CRASH_LOG_DOMAIN,
      '--recurse',
    ],
    failureMessage: 'Failed to list crash logs on iOS device',
    parseFailureMessage: 'Failed to parse iOS device crash log listing',
    timeoutMs: options.timeoutMs ?? IOS_DEVICECTL_TIMEOUT_MS,
    signal: options.signal,
  });
  const listed = parseDevicectlCrashFilesPayload(payload);
  const matchesName = input.match ? compileMatchPredicate(input.match) : undefined;
  const matched = matchesName
    ? listed.artifacts.filter((artifact) => matchesName(artifact.name))
    : listed.artifacts;
  const selected = matched.slice(0, limit);
  const reports = input.outDir
    ? await copySelectedCrashReports(device.id, selected, input.outDir, options)
    : selected;
  const pulledCount = input.outDir ? reports.length : 0;
  const warnings = formatUnsafeSkipWarnings(listed.skippedUnsafeCount);

  return {
    kind: 'debugCrashes',
    platform: 'apple',
    deviceId: device.id,
    ...(input.outDir ? { outDir: input.outDir } : {}),
    matchedCount: matched.length,
    pulledCount,
    reports,
    ...(warnings ? { warnings } : {}),
    message: formatCrashPullSummary(input.outDir, pulledCount, matched.length, reports.length),
  };
}

function parseDevicectlCrashEntry(
  raw: unknown,
): { kind: 'skip' } | { kind: 'unsafe' } | { kind: 'artifact'; artifact: DebugCrashArtifact } {
  if (!raw || typeof raw !== 'object') return { kind: 'skip' };
  const entry = raw as DevicectlFileEntry;
  if (isNonRegularDevicectlEntry(entry)) return { kind: 'skip' };
  const relativePath = readDevicectlRelativePath(entry);
  if (!relativePath) return { kind: 'skip' };
  const category = classifyCrashArtifact(path.posix.basename(relativePath.replaceAll('\\', '/')));
  if (!category) return { kind: 'skip' };
  if (!isSafeRelativeCrashPath(relativePath)) return { kind: 'unsafe' };
  return { kind: 'artifact', artifact: buildDevicectlArtifact(entry, relativePath, category) };
}

function isNonRegularDevicectlEntry(entry: DevicectlFileEntry): boolean {
  return (
    entry.isDirectory === true ||
    entry.resources?.isDirectory === true ||
    entry.resources?.isRegularFile === false
  );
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
    category,
    ...(modifiedAt ? { modifiedAt } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
}

function readDevicectlRelativePath(entry: DevicectlFileEntry): string | undefined {
  if (typeof entry.relativePath === 'string' && entry.relativePath.length > 0) {
    return entry.relativePath;
  }
  return typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : undefined;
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

async function copySelectedCrashReports(
  deviceId: string,
  selected: readonly DebugCrashArtifact[],
  outDir: string,
  options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<DebugCrashArtifact[]> {
  await ensureHostDirectory(outDir);
  const pulled: DebugCrashArtifact[] = [];
  for (const artifact of selected) {
    const destinationPath = resolveSafeDestinationPath(outDir, artifact.relativePath);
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
        artifact.relativePath,
        '--destination',
        destinationPath,
      ],
      { action: `copy crash log ${artifact.relativePath}`, deviceId },
      { timeoutMs: options.timeoutMs ?? IOS_DEVICECTL_TIMEOUT_MS, signal: options.signal },
    );
    pulled.push({ ...artifact, localPath: destinationPath });
  }
  return pulled;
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
