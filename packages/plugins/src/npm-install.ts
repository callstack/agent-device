import fs from 'node:fs';
import path from 'node:path';
import { runCmd } from '@agent-device/host-kit/command';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';

/** The `error.details.reason` values the plugin store's npm install policy refuses with. */
export const PLUGIN_INSTALL_REASONS = {
  // npm is configured with a registry that does not use https.
  insecureRegistry: { reason: 'plugin_registry_insecure' },
  // The install lockfile names a source outside the configured registries or without a SHA-512 integrity.
  sourceUnverified: { reason: 'plugin_source_unverified' },
} as const satisfies ReasonTable<'plugins'>;

/**
 * Runs one npm install into a fresh stage under the store's install policy: a trimmed environment,
 * no lifecycle scripts, log or timing files, certificate checks, https registries only, and a
 * lockfile whose every source is a configured registry origin with a SHA-512 integrity.
 */
export async function installInProject(
  project: string,
  env: NodeJS.ProcessEnv,
  options: { artifact?: string; reportJson?: boolean } = {},
) {
  const installEnv = registryInstallEnv(env);
  const npmPolicy = ['--global=false', '--prefix', project, '--logs-max=0', '--timing=false'];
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
      ...(options.reportJson ? ['--json'] : []),
      ...(options.artifact ? ['--', options.artifact] : []),
    ],
    { cwd: project, env: installEnv, timeoutMs: 120_000 },
  );
  assertLockfileSources(project, origins, options.artifact);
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
    const url =
      typeof registry === 'string' && URL.canParse(registry) ? new URL(registry) : undefined;
    if (url?.protocol !== 'https:')
      throw new AppError(
        'INVALID_ARGS',
        'npm is configured with a registry that does not use https',
        {
          reason: PLUGIN_INSTALL_REASONS.insecureRegistry.reason,
          hint: 'Configure npm with https registries, then retry.',
        },
      );
    origins.add(url.origin);
  }
  if (origins.size === 0)
    throw new AppError('INVALID_ARGS', 'npm reported no registry', {
      reason: PLUGIN_INSTALL_REASONS.insecureRegistry.reason,
    });
  return origins;
}

const SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;

/**
 * Every package the install recorded came from a configured registry origin with a SHA-512
 * integrity. A bundled package travels inside its verified parent, and a local artifact is the
 * caller's own file.
 */
function assertLockfileSources(project: string, origins: Set<string>, artifact?: string): void {
  const lock: unknown = JSON.parse(
    fs.readFileSync(path.join(project, 'package-lock.json'), 'utf8'),
  );
  const packages = isRecord(lock) && isRecord(lock.packages) ? lock.packages : {};
  const local = artifact === undefined ? undefined : `file:${path.relative(project, artifact)}`;
  for (const [key, entry] of Object.entries(packages)) {
    if (key === '' || (isRecord(entry) && entry.inBundle === true)) continue;
    if (isRecord(entry) && local !== undefined && entry.resolved === local) continue;
    const resolved =
      isRecord(entry) && typeof entry.resolved === 'string' && URL.canParse(entry.resolved)
        ? new URL(entry.resolved)
        : undefined;
    const integrity = isRecord(entry) && typeof entry.integrity === 'string' ? entry.integrity : '';
    if (
      resolved?.protocol !== 'https:' ||
      !origins.has(resolved.origin) ||
      !integrity.split(/\s+/).some((token) => SHA512_SRI.test(token))
    )
      throw new AppError(
        'INVALID_ARGS',
        'The plugin install recorded an unverified package source',
        {
          reason: PLUGIN_INSTALL_REASONS.sourceUnverified.reason,
          package: key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length),
        },
      );
  }
}
