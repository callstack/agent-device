import fs from 'node:fs';
import type { ReplayBackendResolver } from '@agent-device/contracts/replay-backend';
import { AppError } from '@agent-device/kernel/errors';
import type { ReplayScriptSourceBundle } from '@agent-device/contracts/replay';
import { resolveUserPath } from '@agent-device/host-kit/path-resolution';
import { resolveReplayFormat } from '@agent-device/ad-script';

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
    return await finishBundle(entry, { [entry]: entrySource }, params.inputPath);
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
  return await finishBundle(entry, files, params.inputPath);
}

async function finishBundle(
  entry: string,
  files: Record<string, string>,
  inputPath: string,
): Promise<ReplayScriptSourceBundle> {
  const totalBytes = Object.values(files).reduce(
    (total, script) => total + Buffer.byteLength(script, 'utf8'),
    0,
  );
  // Function-scoped: the daemon-safe owner of the limit stays out of the warm CLI closure.
  (await import('./daemon-port/script-source.ts')).assertBundleWithinLimit(totalBytes, inputPath);
  return { entry, files };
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
