import path from 'node:path';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { summarizeDebugCrashPull } from '@agent-device/contracts/debug-crash-summary';
import type {
  DebugCrashArtifact,
  DebugCrashCategory,
  DebugCrashFile,
  DebugCrashesResult,
  PullDebugCrashesRuntimeInput,
} from '@agent-device/contracts/observability';
import { execFailureDetails, isCommandTimeoutError } from '@agent-device/host-kit/command';
import { ensureHostDirectory } from '@agent-device/host-kit/host-file';
import { AppError, isRequestCanceledError, type ReasonTable } from '@agent-device/kernel/errors';
import { IOS_DEVICECTL_TIMEOUT_MS } from './config.ts';
import {
  classifyIosDevicectlFailure,
  type IosDevicectlDeviceFailure,
  runIosDevicectlJsonCommand,
  runIosDevicectlJsonRequest,
} from './devicectl.ts';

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

const PULL_FEWER_HINT =
  'Keep the iOS device unlocked and connected, then pull the remaining reports with --match or a smaller --limit.';
const COPY_FAILED_HINT =
  'iOS can remove a report after it is listed. Run debug crashes without --out to see which reports remain, then retry.';

const DEBUG_CRASHES_REASONS = {
  // `debug crashes --out` copied no report. `details.reports` gives the outcome and reason of each one.
  noneCopied: { reason: 'debug_crashes_none_copied' },
} as const satisfies ReasonTable<'debug'>;

/** Why no later report can be copied either. */
type CopyStop = IosDevicectlDeviceFailure | Readonly<{ reason: 'deadline'; hint: string }>;

type CopyFailure = Readonly<{
  reason: Extract<DebugCrashArtifact, { outcome: 'failed' }>['reason'];
  hint: string;
  stop?: CopyStop;
  details?: Record<string, unknown>;
  cause?: Error;
}>;

type DevicectlFileEntry = {
  name?: unknown;
  relativePath?: unknown;
  isDirectory?: unknown;
  resources?: { isDirectory?: unknown; isRegularFile?: unknown; size?: unknown };
  metadata?: { lastModDate?: unknown; size?: unknown };
};

type ParsedCrashFileList = { artifacts: DebugCrashFile[]; skippedUnsafeCount: number };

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

  const artifacts: DebugCrashFile[] = [];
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
  options: { signal?: AbortSignal } = {},
): Promise<DebugCrashesResult> {
  const deadlineAtMs = input.deadlineAtMs ?? Infinity;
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
    timeoutMs: remainingDevicectlTimeoutMs(deadlineAtMs),
    signal: options.signal,
  });
  const listed = parseDevicectlCrashFilesPayload(payload);
  const matchesName = input.match ? compileMatchPredicate(input.match) : undefined;
  const matched = matchesName
    ? listed.artifacts.filter((artifact) => matchesName(artifact.name))
    : listed.artifacts;
  const selected = matched.slice(0, limit);
  const pull = input.outDir
    ? await copySelectedCrashReports(
        device.id,
        selected,
        input.outDir,
        deadlineAtMs,
        options.signal,
      )
    : undefined;
  const reports =
    pull?.reports ?? selected.map((file) => ({ ...file, outcome: 'listed' as const }));
  const warnings = [
    ...formatUnsafeSkipWarnings(listed.skippedUnsafeCount),
    ...(pull?.warning ? [pull.warning] : []),
  ];

  return {
    kind: 'debugCrashes',
    platform: 'apple',
    deviceId: device.id,
    ...(input.outDir ? { outDir: input.outDir } : {}),
    matchedCount: matched.length,
    reports,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(pull
      ? summarizeDebugCrashPull(reports, input.outDir)
      : { pulledCount: 0, message: formatCrashListSummary(matched.length, reports.length) }),
  };
}

function parseDevicectlCrashEntry(
  raw: unknown,
): { kind: 'skip' } | { kind: 'unsafe' } | { kind: 'artifact'; artifact: DebugCrashFile } {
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
): DebugCrashFile {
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

function sortCrashArtifacts(artifacts: readonly DebugCrashFile[]): DebugCrashFile[] {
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
  selected: readonly DebugCrashFile[],
  outDir: string,
  deadlineAtMs: number,
  signal: AbortSignal | undefined,
): Promise<{ reports: DebugCrashArtifact[]; warning?: string }> {
  await ensureHostDirectory(outDir);
  const reports: DebugCrashArtifact[] = [];
  let failure: CopyFailure | undefined;
  let stop: CopyStop | undefined;
  for (const file of selected) {
    signal?.throwIfAborted();
    if (!stop && Date.now() >= deadlineAtMs) stop = { reason: 'deadline', hint: PULL_FEWER_HINT };
    if (stop) {
      reports.push({ ...file, outcome: 'not-attempted', reason: stop.reason });
      continue;
    }
    const localPath = resolveSafeDestinationPath(outDir, file.relativePath);
    const failed = await copyCrashReport(deviceId, file, localPath, deadlineAtMs, signal);
    if (!failed) {
      reports.push({ ...file, outcome: 'pulled', localPath });
      continue;
    }
    failure = failed;
    stop = failed.stop;
    reports.push({ ...file, outcome: 'failed', reason: failed.reason });
  }

  const missed = reports.filter((report) => report.outcome !== 'pulled');
  if (missed.length === 0) return { reports };
  const hint = stop?.hint ?? failure?.hint;
  if (missed.length === reports.length) {
    throw new AppError(
      'COMMAND_FAILED',
      'Failed to copy any crash report from the iOS device',
      {
        ...failure?.details,
        reason: DEBUG_CRASHES_REASONS.noneCopied.reason,
        deviceId,
        reports,
        hint,
      },
      failure?.cause,
    );
  }
  return {
    reports,
    warning: `${missed.length} of ${reports.length} crash reports were not copied from the device. ${hint}`,
  };
}

/** Copies one report. Returns why it failed; only a cancellation throws. */
async function copyCrashReport(
  deviceId: string,
  file: DebugCrashFile,
  destinationPath: string,
  deadlineAtMs: number,
  signal: AbortSignal | undefined,
): Promise<CopyFailure | undefined> {
  try {
    await ensureHostDirectory(path.dirname(destinationPath));
    const outcome = await runIosDevicectlJsonRequest({
      jsonPrefix: 'agent-device-ios-crash-copy',
      args: [
        'devicectl',
        'device',
        'copy',
        'from',
        '--device',
        deviceId,
        '--domain-type',
        CRASH_LOG_DOMAIN,
        '--source',
        file.relativePath,
        '--destination',
        destinationPath,
      ],
      timeoutMs: remainingDevicectlTimeoutMs(deadlineAtMs),
      signal,
    });
    // The exit code decides: a copy that succeeded without readable JSON is still on disk.
    if (outcome.ok || outcome.reason === 'unreadable-json') return undefined;
    // A report or directory name such as `PasscodeDemo` must not read as a locked device.
    const withoutPaths = (text: string) =>
      text.replaceAll(destinationPath, '').replaceAll(file.name, '');
    const { stdout, stderr } = outcome.result;
    const stop =
      classifyIosDevicectlFailure(withoutPaths(stdout), withoutPaths(stderr), outcome.payload) ??
      undefined;
    return {
      reason: stop?.reason ?? 'copy-failed',
      hint: stop?.hint ?? COPY_FAILED_HINT,
      stop,
      details: execFailureDetails(outcome.result),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (isRequestCanceledError(error)) throw error;
    const cause = error instanceof Error ? error : undefined;
    return isCommandTimeoutError(error)
      ? { reason: 'copy-timed-out', hint: PULL_FEWER_HINT, cause }
      : { reason: 'copy-failed', hint: COPY_FAILED_HINT, cause };
  }
}

function remainingDevicectlTimeoutMs(deadlineAtMs: number): number {
  return Math.max(1, Math.min(IOS_DEVICECTL_TIMEOUT_MS, deadlineAtMs - Date.now()));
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

function formatCrashListSummary(matchedCount: number, shownCount: number): string {
  const noun = `crash report${matchedCount === 1 ? '' : 's'}`;
  const suffix = shownCount < matchedCount ? ` (showing ${shownCount})` : '';
  return `Found ${matchedCount} matching ${noun}${suffix}`;
}

function formatUnsafeSkipWarnings(skippedUnsafeCount: number): string[] {
  if (skippedUnsafeCount <= 0) return [];
  const suffix = skippedUnsafeCount === 1 ? 'y' : 'ies';
  return [`Skipped ${skippedUnsafeCount} crash log entr${suffix} with unsafe relative paths.`];
}
