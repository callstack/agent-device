import fs from 'node:fs/promises';
import path from 'node:path';
import type { BuildRequest, MachineBuildRequest } from 'agent-device/plugins';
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

function checkFlag(configuration: string | undefined) {
  if (configuration !== undefined && !['debug', 'release'].includes(configuration))
    refuse('Limrun builds support only debug and release configurations.');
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
  checkFlag(configuration);
  if (!target?.trim() || !Number.isSafeInteger(maxMinutes) || maxMinutes < 1)
    refuse('Limrun requires an iOS scheme and a positive time limit.');
  if (maxMinutes > 60)
    refuse('The Limrun SDK waits at most one hour. Set --max-build-minutes to 60 or less.');
  if (projectDir === '.') return {};
  return selectProject(sourceDir, stagedDir(projectDir));
}

function stagedDir(projectDir: string) {
  const dir = projectDir.split(path.sep).join('/');
  if (path.isAbsolute(dir) || dir.split('/').includes('..'))
    refuse('Select a folder inside the staged repository.');
  return dir;
}

type Manifest = { dependencies?: Record<string, string>; workspaces?: unknown };

function isReactNative(manifest: Manifest | undefined) {
  return Boolean(manifest?.dependencies?.expo ?? manifest?.dependencies?.['react-native']);
}

async function readManifest(sourceDir: string, dir: string): Promise<Manifest | undefined> {
  const manifest = await fs
    .readFile(path.join(sourceDir, dir, 'package.json'), 'utf8')
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  return manifest === undefined ? undefined : JSON.parse(manifest);
}

async function readable<T>(dir: string, read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new AppError(
      'INVALID_ARGS',
      error instanceof SyntaxError
        ? `Invalid JSON in ${dir}/package.json.`
        : `Could not read the staged project in ${dir}.`,
      { ...INPUT.read, dispatched: 'no' },
      error,
    );
  }
}

async function selectProject(sourceDir: string, dir: string): Promise<BuildInput> {
  const input = await readable(dir, async () => {
    const project = await nativeProject(sourceDir, dir);
    if (project) return project;
    if ((await readManifest(sourceDir, dir))?.dependencies?.expo) return { expoAppDir: dir };
    return await nativeProject(sourceDir, path.posix.join(dir, 'ios'));
  });
  if (input) return input;
  refuse(
    'Run from the Git root, an Expo app folder, or a folder with a staged .xcworkspace or .xcodeproj here or under ios/.',
  );
}

const INSTALLS = [
  [/^bun\.lockb?$/, 'bun install --frozen-lockfile'],
  [/^pnpm-lock\.yaml$/, 'pnpm install --frozen-lockfile'],
  [/^yarn\.lock$/, 'yarn install --frozen-lockfile'],
  [/^(package-lock|npm-shrinkwrap)\.json$/, 'npm ci'],
] as const;

/**
 * The machine installs only at the Git root. A React Native or Expo app below it with its own
 * lockfile needs this install too, unless a folder above declares a workspace.
 */
export async function nestedInstall({ sourceDir, projectDir }: MachineBuildRequest) {
  // A selected native project builds even when a package.json near it is broken.
  const read = (dir: string) => readManifest(sourceDir, dir).catch(() => undefined);
  const isApp = async (dir: string) => isReactNative(await read(dir));
  let cwd = stagedDir(projectDir);
  if (path.posix.basename(cwd) === 'ios' && !(await isApp(cwd))) cwd = path.posix.dirname(cwd);
  if (cwd === '.' || !(await isApp(cwd))) return;
  const files = await fs.readdir(path.join(sourceDir, cwd));
  const command = INSTALLS.find(([lockfile]) => files.some((file) => lockfile.test(file)))?.[1];
  if (!command) return;
  for (let dir = cwd; dir !== '.' && !files.includes('pnpm-workspace.yaml');) {
    dir = path.posix.dirname(dir);
    if (await exists(sourceDir, dir, 'pnpm-workspace.yaml')) return;
    if ((await read(dir))?.workspaces) return;
  }
  return { cwd, command };
}

type MachineInput = BuildInput & {
  scheme?: string;
  reactNative: boolean;
  configuration: 'Debug' | 'Release';
};

/**
 * The project and its build settings, with a default for each flag the user left out. A React Native
 * or Expo app is a release build, because a debug build holds no JavaScript and needs Metro.
 */
export async function machineInput(request: MachineBuildRequest): Promise<MachineInput> {
  const { sourceDir, projectDir, target } = request;
  if (request.platform !== 'ios') refuse('This builder supports only iOS.');
  checkFlag(request.configuration);
  const dir = stagedDir(projectDir);
  // React Native keeps package.json next to the ios folder.
  const root = path.posix.basename(dir) === 'ios' ? path.posix.dirname(dir) : dir;
  const manifest = await readable(root, () => readManifest(sourceDir, root));
  const reactNative = isReactNative(manifest);
  const debug = request.configuration ? request.configuration === 'debug' : !reactNative;
  const settings = { reactNative, configuration: debug ? 'Debug' : 'Release' } as const;
  // At the Git root the machine finds an Expo app or generates the project from project.yml.
  const input =
    dir === '.'
      ? await rootProject(sourceDir, manifest?.dependencies?.expo)
      : await selectProject(sourceDir, dir);
  const file = input.workspace ?? input.project;
  if (!file) return { ...input, ...settings, ...(target && { scheme: target }) };
  const xcodeproj = file.replace(/\.xcworkspace$/, '.xcodeproj');
  await checkConfiguration(sourceDir, xcodeproj, settings.configuration);
  const scheme = target ?? (await sharedScheme(sourceDir, xcodeproj, input.workspace));
  const pods = !input.workspace && (await exists(sourceDir, path.posix.dirname(file), 'Podfile'));
  // CocoaPods writes the workspace on the machine, next to the project and with its name.
  const project = pods ? { workspace: file.replace(/\.xcodeproj$/, '.xcworkspace') } : input;
  return { ...project, ...settings, ...(scheme && { scheme }) };
}

async function rootProject(sourceDir: string, expo: unknown): Promise<BuildInput> {
  if (expo) return {};
  const find = (dir: string) => readable(dir, () => nativeProject(sourceDir, dir));
  const project = (await find('.')) ?? (await find('ios'));
  if (project) return project;
  if (await exists(sourceDir, 'project.yml')) return {};
  refuse('No iOS app is at the Git root. Run the command in the folder of the app.');
}

function exists(...parts: string[]) {
  return fs.access(path.join(...parts)).then(
    () => true,
    () => false,
  );
}

/** The scheme the project shares. Without one, the machine picks it. */
async function sharedScheme(sourceDir: string, project: string, workspace?: string) {
  const dirs = [project, workspace].filter((dir) => dir !== undefined);
  const list = (dir: string) => fs.readdir(path.join(sourceDir, dir, 'xcshareddata', 'xcschemes'));
  const files = await Promise.all(dirs.map((dir) => list(dir).catch((): string[] => [])));
  const schemes = [...new Set(files.flat())]
    .filter((f) => f.endsWith('.xcscheme'))
    .map((f) => f.slice(0, -9));
  const name = path.posix.basename(project, '.xcodeproj');
  if (schemes.length <= 1 || schemes.includes(name)) return schemes.length > 1 ? name : schemes[0];
  refuse(`Choose a scheme with --scheme: ${schemes.sort().join(', ')}.`);
}

async function checkConfiguration(sourceDir: string, project: string, wanted: string) {
  const file = path.join(sourceDir, project, 'project.pbxproj');
  const text = (await readable(project, () => fs.readFile(file, 'utf8'))) ?? '';
  const blocks = text.matchAll(/isa = XCBuildConfiguration;.*?\n\t\t\tname = "?([^";\n]+)"?;/gs);
  const names = [...new Set(Array.from(blocks, (match) => match[1]!))];
  if (names.length === 0 || names.includes(wanted)) return;
  refuse(
    `The project has no ${wanted} configuration. It has ${names.join(', ')}. Builds support only Debug and Release.`,
  );
}
