import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';

/** The host-path refusals this module answers with. */
const HOST_PATH_REASONS = {
  // `AGENT_DEVICE_CLAIMS_DIR` is relative, so the shared device-claim store has no fixed home.
  relativeClaimsDir: { reason: 'relative_claims_dir' },
} as const satisfies ReasonTable<'host paths'>;

type PathResolutionOptions = {
  cwd?: string;
  env?: EnvMap;
};

/** A single file name that both Windows and POSIX can use for a downloaded artifact. */
export function portableArtifactFileName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || Buffer.byteLength(value) > 255) return;
  if (/[<>:"/\\|?*\p{Cc}\p{Surrogate}]/u.test(value) || /[. ]$/.test(value)) return;
  const stem = value.split('.')[0]?.trimEnd() ?? '';
  if (/^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]|CONIN\$|CONOUT\$)$/i.test(stem)) return;
  return value;
}

export function resolveHomeDirectory(env?: EnvMap): string {
  return env?.HOME?.trim() || os.homedir();
}

export function expandUserHomePath(inputPath: string, options: PathResolutionOptions = {}): string {
  if (inputPath === '~') return resolveHomeDirectory(options.env);
  const rules = hostPathRules();
  if (inputPath.startsWith('~/') || (rules === path.win32 && inputPath.startsWith('~\\'))) {
    return rules.join(resolveHomeDirectory(options.env), inputPath.slice(2));
  }
  return inputPath;
}

/** Whether a raw path string contains a `..` step using the host's own separators. */
export function hasParentPathStep(value: string): boolean {
  // Before expansion, and of the host's own separators only: a POSIX file name may hold `\`.
  return value.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..');
}

export function resolveUserPath(
  inputPath: string,
  options: PathResolutionOptions & { cwd: string },
): string {
  const expandedPath = expandUserHomePath(inputPath, options);
  const rules = hostPathRules();
  if (rules.isAbsolute(expandedPath)) return expandedPath;
  return rules.resolve(options.cwd, expandedPath);
}

/** The path rules of the host this runs on, read when asked, the way the destination rule reads its platform. */
export function hostPathRules(): path.PlatformPath {
  return process.platform === 'win32' ? path.win32 : path.posix;
}

/**
 * The user's `config.json`, from `AGENT_DEVICE_HOME` or `~/.agent-device`.
 *
 * This lives beside the other expansions rather than in the CLI's config loader because it is the
 * same question those two answer — a location named by the environment becomes an absolute path —
 * and it answers it with nothing but `env`: no option schema, no flag grammar, no command facet.
 * Plugin discovery needs the answer at daemon start and must not acquire the CLI's schema layer to
 * get it (`packages/plugins/src/store.ts`), which is a 153-file zone rather than a path helper.
 */
export function resolveUserConfigPath(env: EnvMap): string {
  const home = env.AGENT_DEVICE_HOME
    ? expandUserHomePath(env.AGENT_DEVICE_HOME, { env })
    : path.join(expandUserHomePath('~', { env }), '.agent-device');
  if (!path.isAbsolute(home))
    throw new AppError('INVALID_ARGS', 'AGENT_DEVICE_HOME must be absolute or ~/...');
  return path.join(home, 'config.json');
}

export function resolveDeviceClaimRoot(env: EnvMap): string {
  const override = env.AGENT_DEVICE_CLAIMS_DIR?.trim();
  if (!override) return path.join(os.homedir(), '.agent-device', 'device-claims');
  // The store is shared by every daemon on the host, so a directory that depends on where one of
  // them happened to start is not a place they can agree on.
  if (!path.isAbsolute(override)) {
    throw new AppError(
      'INVALID_ARGS',
      `AGENT_DEVICE_CLAIMS_DIR must be an absolute path: ${override}`,
      {
        reason: HOST_PATH_REASONS.relativeClaimsDir.reason,
      },
    );
  }
  return path.resolve(override);
}

export type ResolvedNpmCommand = {
  command: string;
  args: string[];
};

export type ResolveNpmCommandParams = {
  env: Readonly<EnvMap>;
  hostOs?: string;
  nodeExecutablePath?: string;
  args: string[];
  hint: string;
  findExecutable?: (cmd: string, env: Readonly<EnvMap>) => AsyncIterable<string>;
};

/**
 * POSIX spawns `npm` from PATH directly. On Windows, npm ships as `npm.cmd`,
 * which `child_process.spawn` rejects without a shell since CVE-2024-27980, so
 * run `npm-cli.js` under the current Node runtime instead, falling back to a
 * native `npm.exe` on PATH when `findExecutable` is provided.
 */
export async function resolveNpmCommand(
  params: ResolveNpmCommandParams,
): Promise<ResolvedNpmCommand> {
  const hostOs = params.hostOs ?? process.platform;
  if (hostOs !== 'win32') return { command: 'npm', args: params.args };

  const nodeExecutablePath = params.nodeExecutablePath ?? process.execPath;
  const npmCliScript = resolveWindowsNpmCliScript(params.env, nodeExecutablePath);
  if (npmCliScript) {
    return { command: nodeExecutablePath, args: [npmCliScript, ...params.args] };
  }

  if (params.findExecutable) {
    for await (const candidate of params.findExecutable('npm.exe', params.env)) {
      return { command: candidate, args: params.args };
    }
  }

  throw new AppError('TOOL_MISSING', 'npm not found in PATH', {
    nodeExecPath: nodeExecutablePath,
    hint: params.hint,
  });
}

function resolveWindowsNpmCliScript(
  env: Readonly<EnvMap>,
  nodeExecutablePath: string,
): string | undefined {
  const advertised = env.npm_execpath?.trim();
  if (advertised) {
    const scriptPath = path.resolve(advertised);
    // pnpm and yarn advertise their own launcher through the same variable.
    if (path.basename(scriptPath) === 'npm-cli.js' && isHostFile(scriptPath)) return scriptPath;
  }
  const bundled = path.join(
    path.dirname(nodeExecutablePath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  return isHostFile(bundled) ? bundled : undefined;
}

function isHostFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
