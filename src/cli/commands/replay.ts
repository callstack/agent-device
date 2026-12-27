import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '@agent-device/kernel/errors';
import { parseReplayScriptDetailed, readReplayScriptMetadata } from '@agent-device/ad-script';
import { readFileIdentity } from '@agent-device/host-kit/file';
import { resolveUserPath } from '@agent-device/host-kit/path-resolution';
import { writeCommandOutput } from './shared.ts';
import type { ClientCommandHandler } from './router-types.ts';
import { writeStderr } from '../process-exit.ts';
import { appendWarningLinesText } from '@agent-device/command-output';

type ReplayCommandParams = Parameters<ClientCommandHandler>[0];

export const replayCommand: ClientCommandHandler = async (params) => {
  const { positionals } = params;
  if (positionals[0] !== 'export') {
    return handleReplayRunCommand(params);
  }
  return await handleReplayExportCommand(params);
};

function handleReplayRunCommand({ positionals, flags }: ReplayCommandParams): false {
  if (positionals.length > 1) {
    throw new AppError('INVALID_ARGS', 'replay accepts exactly one input path: replay <path>');
  }
  if (flags.out !== undefined) {
    throw new AppError('INVALID_ARGS', 'replay --out is only supported with replay export.');
  }
  return false;
}

async function handleReplayExportCommand({
  positionals,
  flags,
  host,
}: ReplayCommandParams): Promise<true> {
  validateReplayExportOptions(positionals, flags);
  const inputPath = positionals[1];
  if (!inputPath) {
    throw new AppError('INVALID_ARGS', 'replay export requires an input path.');
  }

  const sourcePath = resolveUserPath(inputPath, { cwd: host.cwd });
  const script = fs.readFileSync(sourcePath, 'utf8');
  const parsed = parseReplayScriptDetailed(script);
  // `replay export` exports to Maestro, so the conversion goes through that backend's registry
  // entry rather than naming the engine package from the CLI (#3377). This handler is loaded
  // lazily by the router, and the engine sits one further thunk behind the backend.
  const result = await (
    await import('@agent-device/replay-port/replay-backend-registry')
  ).withReplayBackend('maestro', host, (backend) =>
    backend.exportReplayScript(parsed.actions, {
      actionLines: parsed.actionLines,
      metadata: readReplayScriptMetadata(script),
    }),
  );
  const outputPath =
    typeof flags.out === 'string' ? resolveUserPath(flags.out, { cwd: host.cwd }) : undefined;
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const outputIdentity = readFileIdentity(outputPath);
    if (outputIdentity !== undefined && outputIdentity === readFileIdentity(sourcePath)) {
      throw new AppError('INVALID_ARGS', 'replay export cannot overwrite its input script.', {
        hint: 'Choose a different file for --out or omit --out to print the YAML.',
      });
    }
    fs.writeFileSync(outputPath, result.yaml);
  }
  // One folded `Warning:` line per export warning, like every other response warning.
  const warningLines = appendWarningLinesText(null, {
    warnings: result.warnings.map((warning) => `line ${warning.line}: ${warning.message}`),
  });
  if (warningLines) writeStderr(`${warningLines}\n`);

  await writeCommandOutput(
    flags,
    {
      format: 'maestro',
      sourcePath,
      ...(outputPath ? { path: outputPath } : { yaml: result.yaml }),
      warnings: result.warnings,
    },
    () => outputPath ?? result.yaml,
  );
  return true;
}

function validateReplayExportOptions(
  positionals: ReplayCommandParams['positionals'],
  flags: ReplayCommandParams['flags'],
): void {
  if (positionals.length > 2) {
    throw new AppError(
      'INVALID_ARGS',
      'replay export accepts exactly one input path: replay export <file.ad>',
    );
  }
  if (flags.replayUpdate) {
    throw new AppError('INVALID_ARGS', 'replay export does not support --update.');
  }
  if (flags.replayMaestro) {
    throw new AppError('INVALID_ARGS', 'replay export reads .ad files; omit --maestro.');
  }
  if (flags.replayEnv?.length) {
    throw new AppError('INVALID_ARGS', 'replay export does not evaluate --env substitutions.');
  }
}
