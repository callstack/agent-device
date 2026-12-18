import path from 'node:path';
import { isNoEntryError } from './agent-browser-install-paths.ts';
import type { EnvMap } from '@agent-device/kernel/source-value';
import type { ManagedWebBrowserMode } from '@agent-device/contracts/managed-web-backend';
import {
  ensureHostDirectorySync,
  readHostTextFileSync,
  writeHostTextFileSync,
} from '@agent-device/host-kit/host-file';
import { resolveNpmCommand } from '@agent-device/host-kit/path-resolution';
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
  const npm = await resolveNpmCommand({
    env: params.env,
    hostOs: params.machine.hostOs,
    nodeExecutablePath: params.machine.nodeExecutablePath,
    args: [
      'install',
      '--prefix',
      params.packageRoot,
      '--no-global',
      '--no-audit',
      '--no-fund',
      '--no-save',
      params.packageSpec,
    ],
    hint: 'Could not locate npm-cli.js (or a native npm.exe on PATH). Install npm alongside the active Node runtime or set npm_execpath to npm-cli.js, then run `agent-device web setup` again.',
  });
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
  writeHostTextFileSync(
    path.join(params.installDir, 'manifest.json'),
    JSON.stringify(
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
  );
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
