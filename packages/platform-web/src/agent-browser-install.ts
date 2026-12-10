import path from 'node:path';
import { isNoEntryError } from './agent-browser-install-paths.ts';
import { AppError } from '@agent-device/kernel/errors';
import { publishFileSync } from '@agent-device/host-kit/file';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { ManagedWebBrowserMode } from '@agent-device/contracts/managed-web-backend';
import {
  ensureHostDirectorySync,
  hostFileStatSync,
  readHostTextFileSync,
} from '@agent-device/host-kit/host-file';
import type { WebCommandRunner } from './command-host.ts';
import type { WebMachine } from './toolbox.ts';

/**
 * How the managed backend gets onto disk. Kept apart from the tool module,
 * which owns locating and running what this leaves behind.
 */
export async function installManagedAgentBrowserPackage(params: {
  packageRoot: string;
  packageSpec: string;
  timeoutMs: number;
  env: Readonly<EnvMap>;
  /** The host's Node and operating system: the runtime npm has to install for. */
  machine: WebMachine;
  /** The plugin's command route: npm is the host's to spawn, like every other command. */
  commands: WebCommandRunner;
}): Promise<void> {
  ensureHostDirectorySync(params.packageRoot);
  // `--no-global` keeps an ambient `npm_config_global` from redirecting the
  // install out of the managed prefix, where the backend entry would be missed.
  const npm = npmCommand(params.env, params.machine, [
    'install',
    '--prefix',
    params.packageRoot,
    '--no-global',
    '--no-audit',
    '--no-fund',
    '--no-save',
    params.packageSpec,
  ]);
  await params.commands.run(npm.command, npm.args, {
    env: params.env,
    timeoutMs: params.timeoutMs,
  });
}

export function writeManagedAgentBrowserManifest(params: {
  installDir: string;
  packageName: string;
  version: string;
  browserMode: ManagedWebBrowserMode;
  /** The Node the manifest records this install as built for. */
  machine: WebMachine;
}): void {
  publishFileSync({
    destination: path.join(params.installDir, 'manifest.json'),
    preserveExistingMode: true,
    contents: JSON.stringify(
      {
        package: params.packageName,
        version: params.version,
        browserMode: params.browserMode,
        node: params.machine.nodeVersion,
        installedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  });
}

export function readManagedWebBrowserMode(installDir: string): ManagedWebBrowserMode | undefined {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readHostTextFileSync(path.join(installDir, 'manifest.json')));
  } catch (error) {
    if (error instanceof SyntaxError || isNoEntryError(error)) return undefined;
    throw error;
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return undefined;
  if (!('browserMode' in manifest)) return 'managed'; // Older installs always included Chrome.
  const mode = manifest.browserMode;
  return mode === 'attach-only' || mode === 'managed' ? mode : undefined;
}

/**
 * POSIX spawns `npm` from PATH exactly as it always has. Only Windows is
 * broken: npm ships as `npm.cmd` there, which `child_process.spawn` refuses
 * without a shell since the CVE-2024-27980 fix, so its JS entry runs under the
 * current Node runtime instead (#2022).
 */
function npmCommand(
  env: Readonly<EnvMap>,
  machine: WebMachine,
  args: string[],
): { command: string; args: string[] } {
  if (machine.hostOs !== 'win32') return { command: 'npm', args };
  const npmCliScript = resolveWindowsNpmCliScript(env, machine);
  if (!npmCliScript) {
    throw new AppError('TOOL_MISSING', 'npm not found in PATH', {
      nodeExecPath: machine.nodeExecutablePath,
      hint: 'Install Node.js with npm, or add npm to PATH, and run `agent-device web setup` again.',
    });
  }
  return { command: machine.nodeExecutablePath, args: [npmCliScript, ...args] };
}

function resolveWindowsNpmCliScript(
  env: NodeJS.ProcessEnv,
  machine: WebMachine,
): string | undefined {
  const advertised = env.npm_execpath?.trim();
  if (advertised) {
    const scriptPath = path.resolve(advertised);
    // pnpm and yarn advertise their own launcher through the same variable.
    if (path.basename(scriptPath) === 'npm-cli.js' && isFile(scriptPath)) return scriptPath;
  }
  const bundled = path.join(
    path.dirname(machine.nodeExecutablePath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  return isFile(bundled) ? bundled : undefined;
}

function isFile(filePath: string): boolean {
  try {
    return hostFileStatSync(filePath).isFile();
  } catch {
    return false;
  }
}
