import { AppError } from '@agent-device/kernel/errors';
import type { ReplayScriptSourceBundle } from '@agent-device/contracts/replay';
export const REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES = 2 * 1024 * 1024;
const REPLAY_SCRIPT_SOURCE_PATH_MAX_BYTES = 64 * 1024;
const REPLAY_SCRIPT_SOURCE_MAX_BUNDLES = 256;
const REPLAY_SCRIPT_SOURCE_MAX_FILES = 2_048;

/** Admit client-supplied replay sources before any engine reads or splits their text. */
export function assertReplayScriptSourcesWithinLimit(
  flags: Record<string, unknown> | undefined,
): void {
  if (!flags) return;
  const sources = replaySourcesFromFlags(flags);
  if (!sources) return;
  if (sources.length === 0) return;
  if (sources.length > REPLAY_SCRIPT_SOURCE_MAX_BUNDLES) {
    throw new AppError('INVALID_ARGS', 'Replay request carries too many source bundles.', {
      limitCount: REPLAY_SCRIPT_SOURCE_MAX_BUNDLES,
      totalCount: sources.length,
      hint: 'Split the suite or shard it into smaller invocations.',
    });
  }
  const size = { text: 0, paths: 0, files: 0 };
  for (const source of sources) validateReplaySource(source, size);
}

function replaySourcesFromFlags(flags: Record<string, unknown>): unknown[] | undefined {
  const single = flags.replayScriptSource;
  const multiple = flags.replayScriptSources;
  if (single === undefined && multiple === undefined) return undefined;
  if (single !== undefined && multiple !== undefined) invalidReplaySources();
  const sources = multiple === undefined ? [single] : multiple;
  if (!Array.isArray(sources)) invalidReplaySources();
  return sources;
}

function validateReplaySource(
  source: unknown,
  size: { text: number; paths: number; files: number },
): void {
  if (
    !isRecord(source) ||
    typeof source.entry !== 'string' ||
    source.entry.length === 0 ||
    !isRecord(source.files)
  ) {
    invalidReplaySources();
  }
  if (!Object.hasOwn(source.files, source.entry) || typeof source.files[source.entry] !== 'string')
    invalidReplaySources();
  size.paths += Buffer.byteLength(source.entry, 'utf8');
  for (const [filePath, text] of Object.entries(source.files)) {
    if (
      ['__proto__', 'prototype', 'constructor'].includes(filePath) ||
      filePath.length === 0 ||
      typeof text !== 'string'
    )
      invalidReplaySources();
    size.files += 1;
    if (size.files > REPLAY_SCRIPT_SOURCE_MAX_FILES) {
      throw new AppError('INVALID_ARGS', 'Replay request carries too many source files.', {
        limitCount: REPLAY_SCRIPT_SOURCE_MAX_FILES,
        totalCount: size.files,
        hint: 'Split the suite or shard it into smaller invocations.',
      });
    }
    size.paths += Buffer.byteLength(filePath, 'utf8');
    size.text += Buffer.byteLength(text, 'utf8');
    if (size.text > REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES) {
      throw new AppError('INVALID_ARGS', 'Replay script sources exceed the request byte limit.', {
        limitBytes: REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES,
        totalBytes: size.text,
      });
    }
    if (size.paths > REPLAY_SCRIPT_SOURCE_PATH_MAX_BYTES) {
      throw new AppError(
        'INVALID_ARGS',
        'Replay script source paths exceed the request byte limit.',
        {
          limitBytes: REPLAY_SCRIPT_SOURCE_PATH_MAX_BYTES,
          totalBytes: size.paths,
        },
      );
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidReplaySources(): never {
  throw new AppError('INVALID_ARGS', 'Replay script sources must contain an entry and text files.');
}

export const REPLAY_SCRIPT_SOURCE_REQUIRED_MESSAGE =
  'This replay request carries no script sources. Replay scripts are read by the client and sent with the request; upgrade the agent-device client that issued it to a version that sends script sources.';

export function readReplayScriptSourceFile(
  bundle: ReplayScriptSourceBundle,
  resolvedPath: string,
): string {
  const script = Object.hasOwn(bundle.files, resolvedPath) ? bundle.files[resolvedPath] : undefined;
  if (script === undefined) {
    throw new AppError(
      'INVALID_ARGS',
      `replay script source is missing ${resolvedPath}; it was not part of the script sources sent with this request.`,
      { path: resolvedPath, entry: bundle.entry },
    );
  }
  return script;
}
