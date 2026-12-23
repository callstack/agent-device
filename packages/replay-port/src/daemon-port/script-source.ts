import { AppError } from '@agent-device/kernel/errors';
import type { ReplayScriptSourceBundle } from '@agent-device/contracts/replay';

export const REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES = 2 * 1024 * 1024;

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

/**
 * The daemon's check of the script sources a client sent: each bundle is an entry plus text files
 * and stays within the per-bundle limit. A suite may carry any number of bundles.
 */
export function assertReplayRequestScriptSources(
  flags: { replayScriptSource?: unknown; replayScriptSources?: unknown } | undefined,
): void {
  const { replayScriptSource: single, replayScriptSources: suite = [] } = flags ?? {};
  if (!Array.isArray(suite)) throw invalidScriptSourceBundle();
  for (const bundle of single === undefined ? suite : [single, ...suite]) {
    const { entry, files } = (bundle ?? {}) as { entry?: unknown; files?: unknown };
    if (typeof entry !== 'string' || typeof files !== 'object' || !files || Array.isArray(files)) {
      throw invalidScriptSourceBundle();
    }
    let totalBytes = 0;
    for (const script of Object.values(files)) {
      if (typeof script !== 'string') throw invalidScriptSourceBundle();
      totalBytes += Buffer.byteLength(script, 'utf8');
    }
    assertBundleWithinLimit(totalBytes, entry);
  }
}

function invalidScriptSourceBundle(): AppError {
  return new AppError(
    'INVALID_ARGS',
    'replay script sources must be bundles of an entry path and text files.',
  );
}

export function assertBundleWithinLimit(totalBytes: number, inputPath: string): void {
  if (totalBytes <= REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES) return;
  throw new AppError(
    'INVALID_ARGS',
    `replay script sources for ${inputPath} total ${totalBytes} bytes, over the ${REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES}-byte limit; split the flow or drop unused runFlow includes.`,
    { limitBytes: REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES, totalBytes },
  );
}
