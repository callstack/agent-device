import fs from 'node:fs';
import path from 'node:path';
import {
  canStripObjectiveCCommentLines,
  shouldSkipRunnerEntry,
  stripRunnerUnitTestBlocks,
} from '../package-apple-runner-source.mjs';
import { stripSwiftComments } from '../strip-swift-comments.mjs';

const SOURCE_DIR = path.join('apple', 'runner');
export const PACKAGED_RUNNER_DIR = 'dist/apple/runner';
const RUNNER_SOURCE_FILE = /\.(swift|m|h)$/;

// Check line position independently of the rewriter. Block comments can become spaces,
// but each surviving run of non-whitespace must come from this checkout line, in order.
function comesFromSameLine(source: string, packaged: string): boolean {
  let offset = 0;
  for (const part of packaged.match(/\S+/g) ?? []) {
    const start = source.indexOf(part, offset);
    if (start === -1) return false;
    offset = start + part.length;
  }
  return true;
}

export function parityFailures(
  relativePath: string,
  sourceText: string,
  packagedText: string,
): string[] {
  const sourceLines = sourceText.split('\n');
  const packagedLines = packagedText.split('\n');
  if (sourceLines.length !== packagedLines.length) {
    return [
      `${relativePath}: packaged source has ${packagedLines.length} lines, checkout has ${sourceLines.length}. ` +
        'Packaging must empty a removed line, not delete it.',
    ];
  }
  if (/\.(m|h)$/.test(relativePath)) {
    const strip = canStripObjectiveCCommentLines(sourceText);
    for (const [index, line] of sourceLines.entries()) {
      const expected = strip ? line.replace(/^[ \t]*\/\/[^\r]*/, '') : line;
      if (packagedLines[index] === expected) continue;
      const reason =
        expected === line
          ? 'packaging changed protected Objective-C source'
          : 'packaging must blank the standalone Objective-C comment and preserve its line ending';
      return [`${relativePath}:${index + 1}: ${reason}.`];
    }
    return [];
  }
  const production = stripRunnerUnitTestBlocks(sourceText, relativePath);
  const expected = stripSwiftComments(production.contents, relativePath).contents.split('\n');
  const changed = packagedLines.findIndex(
    (line, index) => line !== expected[index] || !comesFromSameLine(sourceLines[index]!, line),
  );
  if (changed === -1) return [];
  return [
    `${relativePath}:${changed + 1}: packaged Swift must preserve code after removing comments and unit-test blocks.`,
  ];
}

export function runnerSourceFilesUnder(root: string, checkout = false, relativeDir = ''): string[] {
  const entries = fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true });
  return entries.flatMap((entry) => {
    const relativePath = path.join(relativeDir, entry.name);
    if (checkout && shouldSkipRunnerEntry(entry, relativePath)) return [];
    if (entry.isDirectory()) return runnerSourceFilesUnder(root, checkout, relativePath);
    return entry.isFile() && RUNNER_SOURCE_FILE.test(entry.name) ? [relativePath] : [];
  });
}

/** One packed file: the `package.json`-relative path and the bytes the tarball carries. */
export type PackedFile = {
  readonly path: string;
  readonly contents: string;
};

export function runnerSourceFailures(repoRoot: string, files: readonly PackedFile[]): string[] {
  const checkout = path.join(repoRoot, SOURCE_DIR);
  const missing = new Set(runnerSourceFilesUnder(checkout, true));
  const failures: string[] = [];
  for (const file of files) {
    if (!RUNNER_SOURCE_FILE.test(file.path)) continue;
    const relativePath = path.relative(PACKAGED_RUNNER_DIR, file.path);
    if (!missing.delete(relativePath)) {
      failures.push(file.path + ': no production runner source in the checkout.');
      continue;
    }
    const source = fs.readFileSync(path.join(checkout, relativePath), 'utf8');
    failures.push(...parityFailures(file.path, source, file.contents));
  }
  for (const file of missing) {
    failures.push(path.join(PACKAGED_RUNNER_DIR, file) + ': missing packaged runner source.');
  }
  return failures;
}
