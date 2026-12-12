import fs from 'node:fs';
import path from 'node:path';
import { canStripObjectiveCCommentLines } from '../package-apple-runner-source.mjs';
import { stripSwiftComments } from '../strip-swift-comments.mjs';

const SOURCE_DIR = path.join('apple', 'runner');
export const PACKAGED_RUNNER_DIR = 'dist/apple/runner';
export const RUNNER_SOURCE_FILE = /\.(swift|m|h)$/;

/**
 * A Swift declaration and its name. Matched per line and used as a line-number anchor, so it is
 * deliberately independent of the rewrite: it reads the name out of whatever the line still holds
 * rather than comparing the two lines, which a removed trailing comment would break.
 */
const DECLARATION = /\b(actor|class|enum|extension|func|protocol|struct)\s+([A-Za-z_]\w*)/;

/** The declaration each line declares, keyed by 1-based line number. */
export function declarationsByLine(text: string): Map<number, string> {
  const declarations = new Map<number, string>();
  for (const [index, line] of text.split('\n').entries()) {
    const match = DECLARATION.exec(line);
    if (match) declarations.set(index + 1, `${match[1]} ${match[2]}`);
  }
  return declarations;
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
  if (stripSwiftComments(packagedText, relativePath).removedComments > 0) {
    return [`${relativePath}: packaged Swift still contains comments.`];
  }
  const sourceDeclarations = declarationsByLine(sourceText);
  return [...declarationsByLine(packagedText)]
    .filter(([line, declaration]) => sourceDeclarations.get(line) !== declaration)
    .map(
      ([line, declaration]) =>
        `${relativePath}:${line}: packaged \`${declaration}\` is \`` +
        `${sourceDeclarations.get(line) ?? '(blank)'}\` at the same line of the checkout.`,
    );
}

export function runnerSourceFailures(
  repoRoot: string,
  packedPath: string,
  contents: string,
): string[] {
  const relativePath = path.relative(PACKAGED_RUNNER_DIR, packedPath);
  const sourcePath = path.join(repoRoot, SOURCE_DIR, relativePath);
  if (!fs.existsSync(sourcePath)) {
    return [`${packedPath} has no counterpart in ${SOURCE_DIR}.`];
  }
  return parityFailures(packedPath, fs.readFileSync(sourcePath, 'utf8'), contents);
}
