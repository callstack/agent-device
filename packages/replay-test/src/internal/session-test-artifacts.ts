import fs from 'node:fs';
import path from 'node:path';
import { trimEdgeDashes } from '@agent-device/kernel/collections';
import type { ReplayTestAttemptOutcome } from '@agent-device/contracts/replay-test-execution';

/**
 * `test`'s default artifacts root when `--artifacts-dir` is not given. `packages/remote/src/daemon-artifacts.ts`
 * keeps its own copy of this literal (to redirect a remote request without resolving anything
 * against the daemon's `cwd`, #2246): pulling it from `@agent-device/contracts` instead grew this
 * package's eager import closure by 3 modules for one string, past its pinned budget
 * (`scripts/__tests__/eager-closure-budgets.test.ts`) — not worth it for a value that changes
 * only if this line does.
 */
export const DEFAULT_TEST_ARTIFACTS_ROOT = '.agent-device/test-artifacts';

export function resolveReplayTestArtifactsDir(params: {
  artifactsDir?: string;
  cwd?: string;
  suiteInvocationId: string;
}): string {
  const { artifactsDir, cwd, suiteInvocationId } = params;
  // `artifactsDir` arrives already home-expanded: resolving `~` and the caller's cwd is host
  // work, done once when the daemon builds the suite request.
  const resolvedRoot = path.resolve(cwd ?? '.', artifactsDir ?? DEFAULT_TEST_ARTIFACTS_ROOT);
  return path.join(resolvedRoot, suiteInvocationId);
}

export function buildReplayTestArtifactSlug(filePath: string, cwd?: string): string {
  const relativePath = cwd ? path.relative(cwd, filePath) : path.basename(filePath);
  const value =
    relativePath.length === 0 || relativePath.startsWith('..')
      ? path.basename(filePath)
      : relativePath;
  return (
    trimEdgeDashes(
      value
        .toLowerCase()
        .replaceAll(/[\\/]+/g, '__')
        .replaceAll(/[^a-z0-9._-]+/g, '-'),
    ) || 'test'
  );
}

export function prepareReplayTestAttemptArtifacts(
  filePath: string,
  attemptArtifactsDir: string,
  sourceText: string,
): void {
  fs.mkdirSync(attemptArtifactsDir, { recursive: true });
  copyReplaySourceFile(filePath, attemptArtifactsDir, sourceText);
}

export function materializeReplayTestAttemptArtifacts(params: {
  outcome: ReplayTestAttemptOutcome;
  artifactNames?: ReadonlyMap<string, string>;
  filePath: string;
  sessionName: string;
  attempts: number;
  maxAttempts: number;
  attemptArtifactsDir: string;
}): ReplayTestAttemptOutcome {
  const { outcome, filePath, sessionName, attempts, maxAttempts, attemptArtifactsDir } = params;
  const passed = outcome.status === 'passed';
  const sourcePaths = new Set(outcome.artifactPaths);
  if (outcome.status === 'failed' && typeof outcome.error.logPath === 'string') {
    sourcePaths.add(outcome.error.logPath);
  }
  const resultPath = path.join(attemptArtifactsDir, 'result.txt');
  const failurePath = path.join(attemptArtifactsDir, 'failure.txt');
  const copiedArtifacts = copyReplayTestArtifacts(
    [...sourcePaths],
    attemptArtifactsDir,
    [resultPath, failurePath],
    params.artifactNames,
  );

  const lines = [
    `file: ${filePath}`,
    `session: ${sessionName}`,
    `attempt: ${attempts}/${maxAttempts}`,
    `status: ${passed ? 'passed' : 'failed'}`,
  ];

  appendAttemptResult(lines, outcome);

  if (copiedArtifacts.size > 0) {
    const names = Array.from(copiedArtifacts.values(), (entry) => path.basename(entry));
    lines.push(`copiedArtifacts: ${names.join(', ')}`);
  }

  const output = `${lines.join('\n')}\n`;
  fs.writeFileSync(resultPath, output);
  if (!passed) {
    fs.writeFileSync(failurePath, output);
  }
  if (passed || !params.artifactNames?.size) return outcome;
  const details = outcome.error.details;
  if (!Array.isArray(details?.artifactPaths)) return outcome;
  const artifactPaths = details.artifactPaths.map(
    (source) => copiedArtifacts.get(source) ?? source,
  );
  return { ...outcome, error: { ...outcome.error, details: { ...details, artifactPaths } } };
}

function appendAttemptResult(lines: string[], outcome: ReplayTestAttemptOutcome): void {
  if (outcome.status === 'passed') {
    lines.push(`replayed: ${outcome.replayed}`, `healed: ${outcome.healed}`);
  } else {
    lines.push(`code: ${outcome.error.code}`, `message: ${outcome.error.message}`);
    if (outcome.error.hint) lines.push(`hint: ${outcome.error.hint}`);
    if (outcome.error.diagnosticId) lines.push(`diagnosticId: ${outcome.error.diagnosticId}`);
    if (outcome.error.logPath) lines.push(`logPath: ${outcome.error.logPath}`);
    if (outcome.error.details?.reason === 'timeout') {
      lines.push('timeoutMode: cooperative');
    }
  }
}

function copyReplayTestArtifacts(
  paths: string[],
  attemptArtifactsDir: string,
  manifestPaths: string[],
  artifactNames?: ReadonlyMap<string, string>,
): Map<string, string> {
  const copiedPaths = new Map<string, string>();
  const manifestNames = new Set(manifestPaths.map((entry) => archiveNameKey(path.basename(entry))));
  // The client unpacking the archive may use a case-insensitive or Unicode-normalizing volume.
  const reservedNames = new Set(manifestNames);
  if (artifactNames?.size) {
    for (const name of fs.readdirSync(attemptArtifactsDir)) reservedNames.add(archiveNameKey(name));
  }
  for (const sourcePath of paths) {
    if (!isExistingFile(sourcePath)) continue;
    const sourceName = path.basename(sourcePath);
    if (
      path.resolve(sourcePath) === path.resolve(attemptArtifactsDir, sourceName) &&
      !manifestNames.has(archiveNameKey(sourceName))
    ) {
      copiedPaths.set(sourcePath, sourcePath);
      continue;
    }
    const requested = artifactNames?.get(sourcePath);
    let fileName = buildUniqueArtifactFileName(
      requested ?? sourceName,
      attemptArtifactsDir,
      reservedNames,
    );
    if (requested && Buffer.byteLength(fileName) > 255) {
      fileName = buildUniqueArtifactFileName(sourceName, attemptArtifactsDir, reservedNames);
    }
    const destinationPath = path.join(attemptArtifactsDir, fileName);
    fs.copyFileSync(sourcePath, destinationPath);
    if (artifactNames?.size) reservedNames.add(archiveNameKey(fileName));
    copiedPaths.set(sourcePath, destinationPath);
  }
  return copiedPaths;
}

function copyReplaySourceFile(
  filePath: string,
  attemptArtifactsDir: string,
  sourceText: string,
): void {
  const genericReplayPath = path.join(attemptArtifactsDir, 'replay.ad');
  // The daemon writes the shipped text and never reads the entry path, because a remote daemon
  // does not share the caller's disk and a daemon-side read would copy a daemon-host file into
  // downloadable artifacts.
  fs.writeFileSync(genericReplayPath, sourceText);

  // Sources that are not native `.ad` keep their original filename alongside `replay.ad`, so
  // CI artifacts point back at the flow the author wrote. This is artifact naming, not format
  // routing — it asks what the file is called, never which engine will run it.
  if (path.extname(filePath).toLowerCase() === '.ad') return;
  // Keep replay.ad for existing artifact consumers, and preserve the original
  // Maestro filename so CI artifacts point back to the source flow.
  const originalReplayPath = path.join(attemptArtifactsDir, path.basename(filePath));
  if (path.resolve(originalReplayPath) === path.resolve(genericReplayPath)) return;
  fs.writeFileSync(originalReplayPath, sourceText);
}

function archiveNameKey(name: string): string {
  // Lowercase alone misses names such as σ and ς, which share the uppercase form Σ.
  return name.normalize().toLowerCase().toUpperCase();
}

function buildUniqueArtifactFileName(
  fileName: string,
  attemptArtifactsDir: string,
  reservedNames: ReadonlySet<string>,
): string {
  const extension = path.extname(fileName);
  const stem = extension ? fileName.slice(0, -extension.length) : fileName;
  let candidate = fileName;
  let suffix = 2;
  while (
    reservedNames.has(archiveNameKey(candidate)) ||
    fs.existsSync(path.join(attemptArtifactsDir, candidate))
  ) {
    candidate = `${stem}-${suffix++}${extension}`;
  }
  return candidate;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
