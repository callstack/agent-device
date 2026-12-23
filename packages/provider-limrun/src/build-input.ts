import fs from 'node:fs/promises';
import path from 'node:path';
import type { BuildRequest } from 'agent-device/plugins';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';

const INPUT = {
  // Specify an iOS scheme and select one workspace, Xcode project or Expo app in a subfolder.
  options: { reason: 'limrun_build_unsupported' },
  // Check that the staged project is readable and its package.json is valid JSON.
  read: { reason: 'limrun_build_input_unreadable' },
} as const satisfies ReasonTable<'limrun'>;

function refuse(message: string): never {
  throw new AppError('INVALID_ARGS', message, { ...INPUT.options, dispatched: 'no' });
}

async function nativeProject(root: string, dir: string) {
  const entries = await fs.readdir(path.join(root, dir), { withFileTypes: true });
  for (const suffix of ['.xcworkspace', '.xcodeproj']) {
    const matches = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith(suffix));
    if (matches.length > 1)
      refuse(
        `Multiple ${suffix} directories in ${dir}. Select a folder with one workspace or project.`,
      );
    const match = matches[0];
    if (match) {
      const file = path.posix.join(dir, match.name);
      return suffix === '.xcworkspace' ? { workspace: file } : { project: file };
    }
  }
}

type BuildInput = { project?: string; workspace?: string; expoAppDir?: string };

export async function buildInput(request: BuildRequest): Promise<BuildInput> {
  const { target, maxMinutes, sourceDir, projectDir, configuration } = request;
  if (request.platform !== 'ios') refuse('Limrun builds support only iOS.');
  if (configuration !== undefined && !['debug', 'release'].includes(configuration))
    refuse('Limrun builds support only debug and release configurations.');
  if (!target?.trim() || !Number.isSafeInteger(maxMinutes) || maxMinutes < 1)
    refuse('Limrun requires an iOS scheme and a positive time limit.');
  if (maxMinutes > 60)
    refuse('The Limrun SDK waits at most one hour. Set --max-build-minutes to 60 or less.');
  if (projectDir === '.') return {};
  const dir = projectDir.split(path.sep).join('/');
  if (path.isAbsolute(dir) || dir.split('/').includes('..'))
    refuse('Select a folder inside the staged repository.');
  return selectProject(sourceDir, dir);
}

async function selectProject(sourceDir: string, dir: string): Promise<BuildInput> {
  try {
    const project = await nativeProject(sourceDir, dir);
    if (project) return project;
    const manifest = await fs
      .readFile(path.join(sourceDir, dir, 'package.json'), 'utf8')
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    if (manifest !== undefined && JSON.parse(manifest)?.dependencies?.expo)
      return { expoAppDir: dir };
    const native = await nativeProject(sourceDir, path.posix.join(dir, 'ios'));
    if (native) return native;
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new AppError(
        'INVALID_ARGS',
        error instanceof SyntaxError
          ? `Invalid JSON in ${dir}/package.json.`
          : `Could not read the staged project in ${dir}.`,
        { ...INPUT.read, dispatched: 'no' },
        error,
      );
  }
  refuse(
    'Run from the Git root, an Expo app folder, or a folder with a staged .xcworkspace or .xcodeproj here or under ios/.',
  );
}
