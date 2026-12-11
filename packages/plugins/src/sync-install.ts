import fs from 'node:fs';
import path from 'node:path';
import { runCmd } from '@agent-device/host-kit/command';
import { admitPrivateRoot, PROCESS_LOCK_REASONS } from '@agent-device/host-kit/file';
import { AppError, normalizeError, type ReasonTable } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import type { PluginSyncFailure, PluginSyncOutcome } from './plugin-sync.ts';

/**
 * The `error.details.reason` values the automatic core-release sync refuses with. Explicit
 * `plugins add` and `plugins update` keep the caller's npm environment and never apply them.
 */
const PLUGIN_SYNC_REASONS = {
  // The plugin home or its plugins directory is a link, open to other users, or owned by another user.
  homeNotPrivate: { reason: 'plugin_home_not_private' },
  // npm is configured with a registry that does not use https.
  insecureRegistry: { reason: 'plugin_registry_insecure' },
  // The install lockfile names a source outside the configured registries or without a SHA-512 integrity.
  sourceUnverified: { reason: 'plugin_source_unverified' },
} as const satisfies ReasonTable<'plugins'>;

/** A failed core-release sync with its bounded cause. It never carries npm output. */
export class PluginSyncError extends Error {
  readonly failure: PluginSyncFailure;

  constructor(failure: PluginSyncFailure, cause?: unknown) {
    super(`Plugin synchronization failed: ${failure}`, { cause });
    this.failure = failure;
  }
}

const DENIED_CODES: ReadonlySet<unknown> = new Set(['EACCES', 'EPERM', 'EROFS']);

export function classifySyncError(error: unknown): PluginSyncOutcome {
  if (error instanceof PluginSyncError) return error.failure;
  const reason = error instanceof AppError ? error.details?.reason : undefined;
  if (reason === PROCESS_LOCK_REASONS.timeout.reason) return 'busy';
  if (reason === PLUGIN_SYNC_REASONS.homeNotPrivate.reason) return 'denied';
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (DENIED_CODES.has((cause as NodeJS.ErrnoException).code)) return 'denied';
  }
  return 'install failed';
}

/**
 * Admits the plugin home, and its `plugins` directory when present, as private directories this
 * user owns. A home reached through a link is judged where it resolves, as explicit plugin
 * commands use it. On Windows only the home is created.
 */
export function admitPluginHome(directory: string): string {
  const spelled = path.resolve(directory);
  const root = fs.existsSync(spelled) ? fs.realpathSync(spelled) : spelled;
  if (process.platform === 'win32') {
    fs.mkdirSync(root, { recursive: true });
    return fs.realpathSync(root);
  }
  const admission = admitPrivateRoot({
    rootPath: root,
    mode: 'establish',
    managedDirs: ['plugins'],
  });
  if (admission.status === 'refused') throw homeNotPrivate(admission.component);
  return fs.realpathSync(root);
}

function homeNotPrivate(component: string): AppError {
  return new AppError('INVALID_ARGS', 'The plugin home must be a private directory you own', {
    reason: PLUGIN_SYNC_REASONS.homeNotPrivate.reason,
    component,
    hint: `Make ${component} a directory owned by you that other users cannot write, then retry.`,
  });
}

/**
 * Creates the stage's project directory itself, never one that exists or sits behind a link. The
 * `plugins` directory is created on first use and must be a real directory this user owns.
 */
export function createStageProject(project: string): void {
  const plugins = path.dirname(project);
  try {
    fs.mkdirSync(plugins, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = fs.lstatSync(plugins);
  if (!stat.isDirectory() || (process.getuid !== undefined && stat.uid !== process.getuid()))
    throw homeNotPrivate(plugins);
  fs.mkdirSync(project, { mode: 0o700 });
}

/**
 * Installs the staged project under the sync's policy: a trimmed environment, no lifecycle
 * scripts, log or timing files, certificate checks, https registries only, and a lockfile whose
 * every source is a configured registry origin with a SHA-512 integrity. npm follows registry
 * redirects itself, so a redirect to plain http is caught only by the lockfile check afterwards.
 */
export async function installCoreRelease(project: string, env: NodeJS.ProcessEnv): Promise<void> {
  const installEnv = registryInstallEnv(env);
  const npmPolicy = ['--global=false', '--prefix', project, '--logs-max=0', '--timing=false'];
  try {
    const origins = await readRegistryOrigins(project, installEnv, npmPolicy);
    await runCmd(
      'npm',
      [
        'install',
        ...npmPolicy,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--workspaces=false',
        '--package-lock=true',
        '--strict-ssl=true',
        '--json',
      ],
      { cwd: project, env: installEnv, timeoutMs: 120_000 },
    );
    assertLockfileSources(project, origins);
  } catch (error) {
    throw new PluginSyncError(npmSyncFailure(error), error);
  }
}

// npm reads these to reach the registry; cloud credentials and other agent-device settings stay out.
const INSTALL_ENV_NAMES = new Set([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'COMSPEC',
  'TMPDIR',
  'TMP',
  'TEMP',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);

function registryInstallEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scoped: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const name = key.toUpperCase();
    if (value !== undefined && (INSTALL_ENV_NAMES.has(name) || name.startsWith('NPM_CONFIG_')))
      scoped[key] = value;
  }
  return scoped;
}

/** The origins of every registry npm would use, default and scoped, read from its effective config. */
async function readRegistryOrigins(
  project: string,
  env: NodeJS.ProcessEnv,
  npmPolicy: readonly string[],
): Promise<Set<string>> {
  const { stdout } = await runCmd('npm', ['config', 'list', '--json', ...npmPolicy], {
    cwd: project,
    env,
    timeoutMs: 30_000,
  });
  const config: unknown = JSON.parse(stdout);
  const registries = isRecord(config)
    ? Object.entries(config).filter(([key]) => key === 'registry' || key.endsWith(':registry'))
    : [];
  const origins = new Set<string>();
  for (const [, registry] of registries) {
    const url = httpsUrl(registry);
    if (!url)
      throw new AppError(
        'INVALID_ARGS',
        'npm is configured with a registry that does not use https',
        {
          reason: PLUGIN_SYNC_REASONS.insecureRegistry.reason,
        },
      );
    origins.add(url.origin);
  }
  if (origins.size === 0)
    throw new AppError('INVALID_ARGS', 'npm reported no registry', {
      reason: PLUGIN_SYNC_REASONS.insecureRegistry.reason,
    });
  return origins;
}

function httpsUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === 'https:' ? url : undefined;
}

const SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;

/**
 * Every package the install recorded came from a configured registry origin with a SHA-512
 * integrity. A bundled package travels inside its verified parent.
 */
function assertLockfileSources(project: string, origins: Set<string>): void {
  const lock: unknown = JSON.parse(
    fs.readFileSync(path.join(project, 'package-lock.json'), 'utf8'),
  );
  const packages = isRecord(lock) && isRecord(lock.packages) ? lock.packages : {};
  for (const [key, entry] of Object.entries(packages)) {
    if (key === '' || isVerifiedSource(entry, origins)) continue;
    throw new AppError('INVALID_ARGS', 'The plugin install recorded an unverified package source', {
      reason: PLUGIN_SYNC_REASONS.sourceUnverified.reason,
      package: key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length),
    });
  }
}

function isVerifiedSource(entry: unknown, origins: Set<string>): boolean {
  if (!isRecord(entry)) return false;
  if (entry.inBundle === true) return true;
  const resolved = httpsUrl(entry.resolved);
  const integrity = typeof entry.integrity === 'string' ? entry.integrity : '';
  return (
    resolved !== undefined &&
    origins.has(resolved.origin) &&
    integrity.split(/\s+/).some((token) => SHA512_SRI.test(token))
  );
}

const OFFLINE_NPM_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'ERR_SOCKET_TIMEOUT',
  'ETIMEDOUT',
]);

const POLICY_REFUSALS: ReadonlySet<unknown> = new Set([
  PLUGIN_SYNC_REASONS.insecureRegistry.reason,
  PLUGIN_SYNC_REASONS.sourceUnverified.reason,
]);

function npmSyncFailure(error: unknown): PluginSyncFailure {
  const details = normalizeError(error).details;
  if (POLICY_REFUSALS.has(details?.reason)) return 'validation failed';
  const code = readNpmErrorCode(details?.stdout) ?? readNpmErrorCode(details?.stderr);
  if (code === 'ETARGET' || code === 'E404') return 'release unavailable';
  return code !== undefined && OFFLINE_NPM_CODES.has(code) ? 'offline' : 'install failed';
}

function readNpmErrorCode(output: unknown): string | undefined {
  if (typeof output !== 'string') return undefined;
  try {
    const error: unknown = JSON.parse(output)?.error;
    return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
  } catch {
    return undefined;
  }
}
