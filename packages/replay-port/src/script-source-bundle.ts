import fs from 'node:fs';
import type { ReplayBackendResolver } from '@agent-device/contracts/replay-backend';
import { AppError } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import type { ReplayScriptSourceBundle } from '@agent-device/contracts/replay';
import { resolveUserPath } from '@agent-device/host-kit/path-resolution';
import { resolveReplayFormat } from '@agent-device/ad-script';

export const REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES = 2 * 1024 * 1024;

export type ReplayScriptSourceRequest = {
  inputPath: string;
  cwd: string;
  replayBackend?: string;
  hostEnv: NodeJS.ProcessEnv;
  resolveReplayBackend?: ReplayBackendResolver;
  env?: Readonly<Record<string, string>>;
};

export async function loadReplayScriptSourceBundle(
  params: ReplayScriptSourceRequest,
): Promise<ReplayScriptSourceBundle> {
  const entry = resolveUserPath(params.inputPath, { cwd: params.cwd });
  const entrySource = readReplayEntryScript(entry, params.inputPath);
  const backendId = resolveReplayFormat(entry, params.replayBackend);
  if (backendId === 'ad') {
    return finishBundle(entry, { [entry]: entrySource }, params.inputPath);
  }
  // Function-scoped on purpose: the eager-closure budget gate counts a static import here as a
  // module every warm CLI command evaluates, for a format most runs never use (#1802), and the
  // backend's engine sits one thunk behind it (#3377).
  const files = await (
    await import('@agent-device/replay-port/replay-backend-registry')
  ).withReplayBackend(
    backendId,
    { env: params.hostEnv, cwd: params.cwd },
    (backend) =>
      backend.collectSourceFiles({
        entryPath: entry,
        entrySource,
        env: params.env,
        readSource: tryReadScriptFile,
      }),
    params.resolveReplayBackend,
  );
  return finishBundle(entry, files, params.inputPath);
}

function finishBundle(
  entry: string,
  files: Record<string, string>,
  inputPath: string,
): ReplayScriptSourceBundle {
  assertBundleWithinLimit(files, inputPath);
  return { entry, files };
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
    if (
      !isRecord(bundle) ||
      typeof bundle.entry !== 'string' ||
      !isRecord(bundle.files) ||
      !Object.values(bundle.files).every((script) => typeof script === 'string')
    ) {
      throw invalidScriptSourceBundle();
    }
    assertBundleWithinLimit(bundle.files as Record<string, string>, bundle.entry);
  }
}

function invalidScriptSourceBundle(): AppError {
  return new AppError(
    'INVALID_ARGS',
    'replay script sources must be bundles of an entry path and text files.',
  );
}

function readReplayEntryScript(resolvedPath: string, inputPath: string): string {
  try {
    return fs.readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    throw new AppError(
      'INVALID_ARGS',
      `replay script not found on this machine: ${inputPath}`,
      {
        path: resolvedPath,
        hint: 'Replay scripts are read by the client and sent to the daemon, so the path must resolve where you ran the command.',
      },
      error instanceof Error ? error : undefined,
    );
  }
}

function tryReadScriptFile(resolvedPath: string): string | undefined {
  try {
    return fs.readFileSync(resolvedPath, 'utf8');
  } catch {
    return undefined;
  }
}

function assertBundleWithinLimit(files: Record<string, string>, inputPath: string): void {
  const totalBytes = Object.values(files).reduce(
    (total, script) => total + Buffer.byteLength(script, 'utf8'),
    0,
  );
  if (totalBytes <= REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES) return;
  throw new AppError(
    'INVALID_ARGS',
    `replay script sources for ${inputPath} total ${totalBytes} bytes, over the ${REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES}-byte limit; split the flow or drop unused runFlow includes.`,
    { limitBytes: REPLAY_SCRIPT_SOURCE_BUNDLE_MAX_BYTES, totalBytes },
  );
}
