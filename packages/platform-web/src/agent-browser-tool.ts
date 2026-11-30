import path from 'node:path';
import { runCmd, type ExecResult } from '@agent-device/host-kit/command';
import { acquireProcessLock, withProcessLock } from '@agent-device/host-kit/file';
import {
  createHostDirectoryLinkSync,
  ensureHostDirectorySync,
  hostFileExistsSync,
  hostFileLstatSync,
  hostFileStatSync,
  readHostSymbolicLinkSync,
  readHostTextFileSync,
  removeHostFileSync,
} from '@agent-device/host-kit/host-file';
import {
  hostNodeExecutablePath,
  hostNodeVersion,
  hostPlatform,
  hostProcessId,
  readProcessStartTime,
} from '@agent-device/host-kit/process';
import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { ManagedWebBackendStatus } from '@agent-device/contracts/managed-web-backend';
import {
  installManagedAgentBrowserPackage,
  writeManagedAgentBrowserManifest,
} from './agent-browser-install.ts';
import { isNoEntryError, managedInstallPaths } from './agent-browser-install-paths.ts';
import {
  appendAgentDeviceChromeArgs,
  resolveAgentBrowserIdleTimeoutMs,
} from './agent-browser-lifecycle.ts';

const MANAGED_AGENT_BROWSER_VERSION = '0.39.0';

const AGENT_BROWSER = 'agent-browser';
const MINIMUM_WEB_NODE_MAJOR = 24;
const SETUP_TIMEOUT_MS = 5 * 60_000;
const DOCTOR_TIMEOUT_MS = 60_000;

export type AgentBrowserToolStatus = ManagedWebBackendStatus;

export type ManagedAgentBrowserRunOptions = {
  /** The caller's host: its environment selects the state dir and seeds the backend env. */
  host: HostEnvironment;
  stateDir?: string;
  timeoutMs: number;
  allowFailure?: boolean;
  signal?: AbortSignal;
  publicNetworkOnly?: true;
  /** Written to the backend's stdin, for the command that reads its work from it (`batch`). */
  stdin?: string;
};

/**
 * The only way the managed backend is executed. Entry resolution, the Node
 * runtime, the managed environment, and the spawn all live behind this call, so
 * no caller can reintroduce the `.bin` shim that Windows cannot spawn (#2022).
 */
export async function runManagedAgentBrowser(
  args: readonly string[],
  options: ManagedAgentBrowserRunOptions,
): Promise<ExecResult> {
  assertManagedAgentBrowserNetworkPolicy(args, options.publicNetworkOnly);
  const status = getManagedAgentBrowserStatus({ host: options.host, stateDir: options.stateDir });
  if (!status.installed) throw missingManagedToolError(status);
  return await spawnManagedAgentBrowser(status, args, options);
}

export function assertManagedAgentBrowserNetworkPolicy(
  args: readonly string[],
  publicNetworkOnly: true | undefined,
): void {
  if (!publicNetworkOnly || args[0] === 'close') return;
  throw new AppError('UNSUPPORTED_OPERATION', 'Remote web browser network access is unavailable.', {
    reason: AGENT_BROWSER_REFUSAL_REASONS.remoteNetworkUnenforced.reason,
    retriable: false,
  });
}

export async function setupManagedAgentBrowser(options: {
  host: HostEnvironment;
  stateDir?: string;
}): Promise<AgentBrowserToolStatus> {
  const status = getManagedAgentBrowserStatus(options);
  assertWebNodeSupported(status.nodeMajor);
  const processId = hostProcessId();

  return await withProcessLock({
    acquire: () =>
      acquireProcessLock({
        lockDirPath: path.join(status.installDir, '..', '.agent-browser-install.lock'),
        owner: {
          pid: processId,
          startTime: readProcessStartTime(processId),
          acquiredAtMs: Date.now(),
        },
        timeoutMs: SETUP_TIMEOUT_MS,
        description: 'managed agent-browser setup',
      }),
    task: async () => {
      const freshStatus = getManagedAgentBrowserStatus(options);
      if (freshStatus.installed) return freshStatus;
      ensureHostDirectorySync(freshStatus.installDir);
      await installManagedAgentBrowserPackage({
        packageRoot: path.join(freshStatus.installDir, 'package'),
        packageSpec: `${AGENT_BROWSER}@${MANAGED_AGENT_BROWSER_VERSION}`,
        timeoutMs: SETUP_TIMEOUT_MS,
        env: options.host.env,
      });
      // The backend entry only exists once npm has written the package.
      const installedStatus = getManagedAgentBrowserStatus(options);
      if (!installedStatus.entryScript) throw unusableInstallError(installedStatus);
      await spawnManagedAgentBrowser(installedStatus, ['install'], {
        host: options.host,
        timeoutMs: SETUP_TIMEOUT_MS,
      });
      await spawnManagedAgentBrowser(installedStatus, ['doctor', '--offline', '--quick'], {
        host: options.host,
        timeoutMs: DOCTOR_TIMEOUT_MS,
      });
      writeManagedAgentBrowserManifest({
        installDir: installedStatus.installDir,
        packageName: AGENT_BROWSER,
        version: MANAGED_AGENT_BROWSER_VERSION,
      });
      return await getManagedAgentBrowserStatus(options);
    },
  });
}

export async function doctorManagedAgentBrowser(options: {
  host: HostEnvironment;
  stateDir?: string;
}): Promise<{ status: AgentBrowserToolStatus; stdout: string; stderr: string; exitCode: number }> {
  const status = getManagedAgentBrowserStatus(options);
  if (!status.installed) {
    throw missingManagedToolError(status);
  }
  const result = await spawnManagedAgentBrowser(status, ['doctor', '--offline', '--quick'], {
    host: options.host,
    timeoutMs: DOCTOR_TIMEOUT_MS,
    allowFailure: true,
  });
  return { status, ...result };
}

export function getManagedAgentBrowserStatus(options: {
  host: HostEnvironment;
  stateDir?: string;
}): AgentBrowserToolStatus {
  const stateDir =
    options.stateDir ?? options.host.env.AGENT_DEVICE_STATE_DIR ?? defaultStateDir(options.host);
  const { installDir, homeDir, runtimeHomeDir, socketDir } = managedInstallPaths(
    stateDir,
    MANAGED_AGENT_BROWSER_VERSION,
  );
  const packageDir = resolveManagedPackageDir(installDir);
  const binaryPath = resolveManagedBinaryPath(installDir);
  const entryScript = resolveManagedEntryScript(packageDir);
  const installed = entryScript !== undefined && hasManifest(installDir);
  const nodeMajor = Number.parseInt(hostNodeVersion().replace(/^v/, '').split('.')[0] ?? '0', 10);
  return {
    version: MANAGED_AGENT_BROWSER_VERSION,
    stateDir,
    installDir,
    packageDir,
    binaryPath,
    entryScript,
    homeDir,
    runtimeHomeDir,
    socketDir,
    installed,
    nodeMajor,
    nodeSupported: nodeMajor >= MINIMUM_WEB_NODE_MAJOR,
  };
}

// `node <entry>`, never the `node_modules/.bin` shim: that shim is a `.cmd` on
// Windows, which spawn refuses without a shell since CVE-2024-27980 (#2022).
async function spawnManagedAgentBrowser(
  status: AgentBrowserToolStatus,
  args: readonly string[],
  options: Omit<ManagedAgentBrowserRunOptions, 'stateDir'>,
): Promise<ExecResult> {
  if (!status.entryScript) throw missingManagedToolError(status);
  return await runCmd(hostNodeExecutablePath(), [status.entryScript, ...args], {
    allowFailure: options.allowFailure,
    env: managedAgentBrowserEnv(status, options.host.env),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    stdin: options.stdin,
  });
}

function managedAgentBrowserEnv(
  status: AgentBrowserToolStatus,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  ensureHostDirectorySync(status.homeDir);
  ensureRuntimeHomeDir(status);
  ensureHostDirectorySync(status.socketDir);
  return {
    ...env,
    HOME: status.runtimeHomeDir,
    AGENT_BROWSER_SOCKET_DIR: status.socketDir,
    AGENT_BROWSER_IDLE_TIMEOUT_MS: String(resolveAgentBrowserIdleTimeoutMs(env)),
    AGENT_BROWSER_ARGS: appendAgentDeviceChromeArgs(env.AGENT_BROWSER_ARGS, status),
  };
}

function ensureRuntimeHomeDir(status: AgentBrowserToolStatus): void {
  if (status.runtimeHomeDir === status.homeDir) return;
  ensureHostDirectorySync(path.dirname(status.runtimeHomeDir));
  try {
    const stats = hostFileLstatSync(status.runtimeHomeDir);
    if (
      stats.isSymbolicLink() &&
      readHostSymbolicLinkSync(status.runtimeHomeDir) === status.homeDir
    )
      return;
    if (stats.isDirectory()) return;
    if (stats.isSymbolicLink()) removeHostFileSync(status.runtimeHomeDir);
  } catch (error) {
    if (!isNoEntryError(error)) throw error;
  }
  try {
    createHostDirectoryLinkSync(status.homeDir, status.runtimeHomeDir);
  } catch {
    ensureHostDirectorySync(status.runtimeHomeDir);
  }
}

function hasManifest(installDir: string): boolean {
  return hostFileExistsSync(path.join(installDir, 'manifest.json'));
}

/**
 * The backend's declared `bin` entry. Read from the installed manifest rather
 * than hard-coded, because the path inside the package is the package's to
 * choose.
 */
function resolveManagedEntryScript(packageDir: string): string | undefined {
  let bin: unknown;
  try {
    const manifest: unknown = JSON.parse(
      readHostTextFileSync(path.join(packageDir, 'package.json')),
    );
    bin =
      typeof manifest === 'object' && manifest !== null
        ? (manifest as { bin?: unknown }).bin
        : undefined;
  } catch {
    return undefined;
  }
  const declaredPath =
    typeof bin === 'string'
      ? bin
      : typeof bin === 'object' && bin !== null
        ? (bin as Record<string, unknown>)[AGENT_BROWSER]
        : undefined;
  if (typeof declaredPath !== 'string') return undefined;
  const entryScript = path.resolve(packageDir, declaredPath);
  return isFile(entryScript) ? entryScript : undefined;
}

function isFile(filePath: string): boolean {
  try {
    return hostFileStatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveManagedPackageDir(installDir: string): string {
  return path.join(installDir, 'package', 'node_modules', AGENT_BROWSER);
}

function resolveManagedBinaryPath(installDir: string): string {
  const shim = hostPlatform() === 'win32' ? `${AGENT_BROWSER}.cmd` : AGENT_BROWSER;
  return path.join(installDir, 'package', 'node_modules', '.bin', shim);
}

function missingManagedToolError(status: AgentBrowserToolStatus): AppError {
  return new AppError('TOOL_MISSING', 'Managed web browser backend is not installed.', {
    version: MANAGED_AGENT_BROWSER_VERSION,
    installDir: status.installDir,
    hint:
      status.nodeSupported === false
        ? `Web automation requires Node ${MINIMUM_WEB_NODE_MAJOR}+; current Node is ${hostNodeVersion()}.`
        : 'Run `agent-device web setup` to install the managed web backend.',
  });
}

// npm exited 0 but left no runnable entry: reported apart from the
// not-installed-yet case, whose "run web setup" hint is useless in `web setup`.
function unusableInstallError(status: AgentBrowserToolStatus): AppError {
  return new AppError('TOOL_MISSING', 'Managed web backend install produced no runnable entry.', {
    version: MANAGED_AGENT_BROWSER_VERSION,
    installDir: status.installDir,
    packageDir: status.packageDir,
    hint: `Remove ${status.installDir} and run \`agent-device web setup\` again.`,
  });
}

function assertWebNodeSupported(nodeMajor: number): void {
  if (nodeMajor >= MINIMUM_WEB_NODE_MAJOR) return;
  throw new AppError('UNSUPPORTED_OPERATION', 'Web automation requires Node 24 or newer.', {
    currentNode: hostNodeVersion(),
    requiredNodeMajor: MINIMUM_WEB_NODE_MAJOR,
    hint: 'Run agent-device with Node 24+ for web setup and web automation.',
  });
}

function defaultStateDir(host: HostEnvironment): string {
  return path.join(host.env.HOME ?? host.cwd, '.agent-device');
}

export function mapManagedAgentBrowserError(error: unknown): AppError {
  const appError = asAppError(error);
  if (appError.code !== 'TOOL_MISSING') return appError;
  return new AppError(appError.code, appError.message, {
    ...(appError.details ?? {}),
    hint:
      typeof appError.details?.hint === 'string'
        ? appError.details.hint
        : 'Run `agent-device web setup` to install the managed web backend.',
  });
}

/**
 * Why the managed `agent-browser` backend's answer cannot be trusted. The backend runs and prints
 * JSON; these rows include invalid answers, text-entry refusals, and launch policy refusals.
 */
export const AGENT_BROWSER_REFUSAL_REASONS = {
  // A remote tenant's browser cannot run before its public-network proxy is enforced.
  remoteNetworkUnenforced: { reason: 'remote_web_browser_unconfined' },
  // The batch call for a text entry answered with something other than its one echoed entry.
  textEntryResultUnusable: { reason: 'text-entry-result-unusable' },
  // The backend ran the fill or type entry and the page refused it.
  textEntryFailed: { reason: 'text-entry-failed' },
  // Every snapshot ref failed to measure, so the capture's refs belong to no live nodes.
  snapshotRefsUnmeasurable: { reason: 'snapshot-refs-unmeasurable' },
  // The batch call answered with something that is not an entry list.
  batchResultNotAList: { reason: 'batch-result-not-a-list' },
  // The batch answer has a different entry count than the commands that were sent.
  entryCount: { reason: 'entry-count' },
  // A batch answer entry is not an entry shape this backend publishes.
  entryShape: { reason: 'entry-shape' },
  // A batch answer entry echoes a different command than the one that was sent.
  entryCommand: { reason: 'entry-command' },
} as const satisfies ReasonTable<'web backend'>;

/** The refusal shape a batch answer can take, as the provider's batch parser reads it. */
export type AgentBrowserBatchRefusal =
  | typeof AGENT_BROWSER_REFUSAL_REASONS.batchResultNotAList.reason
  | typeof AGENT_BROWSER_REFUSAL_REASONS.entryCount.reason
  | typeof AGENT_BROWSER_REFUSAL_REASONS.entryShape.reason
  | typeof AGENT_BROWSER_REFUSAL_REASONS.entryCommand.reason;
