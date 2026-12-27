import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '@agent-device/kernel/errors';
import { resolveUserPath } from '@agent-device/host-kit/path-resolution';
import { isMaestroYamlPath, maestroBackendRequiredMessage } from '@agent-device/ad-script';

const GLOB_WILDCARDS = new Set(['*', '?', '[', ']', '{', '}']);
const EXTGLOB_OPENERS = new Set(['!', '+', '@']);
type ReplayInputSource = 'directory' | 'file' | 'glob';

/**
 * One traversal and ordering policy for both replay engines. It intentionally
 * matches Maestro: explicit files lead, directories use native DFS order, and
 * glob groups are extension-ranked then lexicographic.
 *
 * #1802: this runs on the CALLER. `test <path-or-glob>` names files on the
 * machine that typed the command, so expanding them daemon-side resolved
 * globs against the wrong filesystem entirely against a remote daemon; the
 * caller expands and then ships each source's text.
 */
export function discoverReplaySourcePaths(params: {
  inputs: string[];
  cwd: string;
  replayBackend?: string;
}): string[] {
  if (params.inputs.includes('')) {
    throw new AppError(
      'INVALID_ARGS',
      "Test paths and globs cannot be empty. Use 'agent-device test .' to search the working directory recursively.",
    );
  }
  const extensions =
    params.replayBackend === 'maestro' ? new Set(['.yaml', '.yml', '.ad']) : new Set(['.ad']);
  const explicitFiles: string[] = [];
  const expandedGroups: string[][] = [];

  for (const input of params.inputs) {
    const expanded = expandReplayInput(input, params.cwd, extensions);
    if (expanded.source === 'file') {
      explicitFiles.push(...expanded.paths);
      continue;
    }
    expandedGroups.push(
      expanded.source === 'directory'
        ? uniqueNormalizedPaths(expanded.paths)
        : sortExpandedPaths(expanded.paths),
    );
  }
  return uniqueNormalizedPaths([...explicitFiles, ...expandedGroups.flat()]);
}

function expandReplayInput(
  input: string,
  cwd: string,
  extensions: ReadonlySet<string>,
): { paths: string[]; source: ReplayInputSource } {
  const expandedInput = resolveUserPath(input, { cwd });
  if (fs.existsSync(expandedInput)) {
    const stat = fs.statSync(expandedInput);
    if (stat.isDirectory()) {
      return {
        paths: readDirectoryPaths(expandedInput, extensions),
        source: 'directory',
      };
    }
    if (stat.isFile()) {
      assertSupportedReplayFile(input, expandedInput, extensions);
      return { paths: [expandedInput], source: 'file' };
    }
    return { paths: [], source: 'file' };
  }

  if (!looksLikeGlob(input)) {
    throw new AppError('INVALID_ARGS', `test input not found: ${input}`);
  }

  const { cwd: globCwd, pattern } = resolveReplayGlob(input, cwd);
  const matches = fs.globSync(pattern, { cwd: globCwd });
  return {
    source: 'glob',
    paths: matches
      .map((match) => path.resolve(globCwd, match))
      .filter(
        (match) => extensions.has(path.extname(match).toLowerCase()) && isExistingFile(match),
      ),
  };
}

function resolveReplayGlob(input: string, cwd: string): { cwd: string; pattern: string } {
  if (!input.startsWith('~/')) return { cwd, pattern: input };

  // Match home expansion's lexical normalization, including **/.., before globbing.
  // Leading parents can point outside a home directory that does not exist.
  const segments = path.join('.', input.slice(2)).split(path.sep);
  let start = 0;
  while (segments[start] === '..') start += 1;

  const parents = segments.slice(0, start).join(path.sep);
  let globCwd = path.resolve(resolveUserPath('~', { cwd }), parents);
  const pattern = segments.slice(start).join(path.sep);

  // Braces can introduce more parents after normalization, as in {.,../..}.
  // Represent each missing directory with !(*) so .. can cancel it during
  // glob expansion, but no sibling can match it if it survives.
  let missingDepth = 0;
  if (pattern.includes('{')) {
    while (!fs.existsSync(globCwd)) {
      const parent = path.dirname(globCwd);
      if (parent === globCwd) break;
      globCwd = parent;
      missingDepth += 1;
    }
  }
  return { cwd: globCwd, pattern: `./${'!(*)/'.repeat(missingDepth)}${pattern}` };
}

function assertSupportedReplayFile(
  input: string,
  expandedInput: string,
  extensions: ReadonlySet<string>,
): void {
  if (extensions.has(path.extname(expandedInput).toLowerCase())) return;
  if (isMaestroYamlPath(expandedInput) && !extensions.has('.yaml')) {
    throw new AppError('INVALID_ARGS', maestroBackendRequiredMessage('test', input));
  }
  throw new AppError('INVALID_ARGS', `test does not support this file type: ${input}`);
}

function readDirectoryPaths(directoryPath: string, extensions: ReadonlySet<string>): string[] {
  const paths: string[] = [];
  const directory = fs.opendirSync(directoryPath);
  try {
    let entry: fs.Dirent | null;
    while ((entry = directory.readSync()) !== null) {
      const filePath = path.join(directoryPath, entry.name);
      if (entry.isDirectory()) {
        paths.push(...readDirectoryPaths(filePath, extensions));
      } else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
        paths.push(filePath);
      }
    }
  } finally {
    directory.closeSync();
  }
  return paths;
}

function sortExpandedPaths(paths: string[]): string[] {
  return paths
    .map((entry) => path.normalize(entry))
    .sort((left, right) => {
      const rank = extensionRank(left) - extensionRank(right);
      return rank === 0 ? left.localeCompare(right) : rank;
    });
}

function extensionRank(filePath: string): number {
  return path.extname(filePath).toLowerCase() === '.ad' ? 1 : 0;
}

function uniqueNormalizedPaths(paths: string[]): string[] {
  return [...new Set(paths.map((entry) => path.normalize(entry)))];
}

/**
 * A wildcard anywhere, or an extended-glob group `!(…)`, `+(…)` or `@(…)` closed before the next path
 * separator. One pass: a `)` closes the latest opener seen since the last separator.
 */
function looksLikeGlob(value: string): boolean {
  let openGroup = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (GLOB_WILDCARDS.has(char)) return true;
    if (char === '/' || char === '\\') openGroup = false;
    else if (char === ')' && openGroup) return true;
    else if (EXTGLOB_OPENERS.has(char) && value[index + 1] === '(') {
      openGroup = true;
      index += 1;
    }
  }
  return false;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
