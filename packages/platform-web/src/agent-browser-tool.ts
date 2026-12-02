import crypto from 'node:crypto';
import path from 'node:path';
import { runCmd, type ExecResult } from '@agent-device/host-kit/command';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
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
import { runtimeSlot } from '@agent-device/host-kit/runtime-slots';
import { currentHostNetworkInterfaces } from '@agent-device/host-kit/transport';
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
import { startPublicNetworkProxy, type PublicNetworkProxy } from './public-network-proxy.ts';
import { readProperty } from './json-utils.ts';

const MANAGED_AGENT_BROWSER_VERSION = '0.42.0';

const AGENT_BROWSER = 'agent-browser';
type ConfinedBrowserHostPlatform = 'darwin' | 'linux';
const CONFINED_BROWSER_HOST_PLATFORMS: ReadonlySet<NodeJS.Platform> =
  new Set<ConfinedBrowserHostPlatform>(['darwin', 'linux']);
const MINIMUM_WEB_NODE_MAJOR = 24;
const SETUP_TIMEOUT_MS = 5 * 60_000;
const DOCTOR_TIMEOUT_MS = 60_000;
const CONFINED_BROWSER_CLEANUP_TIMEOUT_MS = 30_000;
const CONFINED_BROWSER_CLEANUP_RETRY_MS = 30_000;
const CONFINED_RUNTIME_ID = crypto.randomBytes(6).toString('hex');
const CONFINED_PROXIES = Symbol('confinedWebProxies');
type ConfinedBrowserLease = {
  proxy: Promise<PublicNetworkProxy>;
  retiring: boolean;
  stopping?: Promise<ExecResult>;
  retry?: NodeJS.Timeout;
};
const confinedProxies = () =>
  runtimeSlot(
    CONFINED_PROXIES,
    () => new Map<string, ConfinedBrowserLease>(),
    (proxies) => {
      for (const lease of proxies.values()) {
        clearTimeout(lease.retry);
        void lease.proxy.then(
          (value) => value.close(),
          () => undefined,
        );
      }
      proxies.clear();
    },
  );

export type AgentBrowserToolStatus = ManagedWebBackendStatus;

export type ManagedAgentBrowserRunOptions = {
  /** The caller's host: its environment selects the state dir and seeds the backend env. */
  host: HostEnvironment;
  stateDir?: string;
  timeoutMs: number;
  allowFailure?: boolean;
  signal?: AbortSignal;
  publicNetworkOnly?: true;
  session?: string;
  interpretClose?: (result: ExecResult, args: readonly string[]) => unknown;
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
  assertManagedAgentBrowserNetworkPolicy(args, options.publicNetworkOnly, options.session);
  const status = getManagedAgentBrowserStatus(options);
  if (!status.installed) throw missingManagedToolError(status);
  if (!status.publicNetworkOnly) return await spawnManagedAgentBrowser(status, args, options);
  const key = status.socketDir;
  const command = args[0];
  if (command === 'close') {
    const lease = confinedProxies().get(key);
    if (lease) return await stopConfinedBrowser(status, lease, args, options);
    // A confined browser can only launch while this namespace has a lease.
    return { exitCode: 0, stdout: '{"success":true,"data":{"closed":true}}', stderr: '' };
  }
  if (command === 'open') {
    const retiring = confinedProxies().get(key);
    const closeArgs = ['close', ...args.slice(2)];
    const cleanupOptions = confinedCleanupOptions(options);
    if (retiring?.retiring) {
      await stopConfinedBrowser(status, retiring, closeArgs, cleanupOptions);
    }
    const lease = confinedLease(key, true);
    const proxy = await lease.proxy;
    try {
      const proof = proxy.beginRouteProof();
      const result = await spawnManagedAgentBrowser(
        status,
        ['open', proof.url, ...args.slice(2)],
        options,
        proxy.url,
      );
      const routeProofObserved = proof.observed();
      if (result.exitCode !== 0 || !routeProofObserved) {
        throw unconfinedBrowserError({ routeProofExitCode: result.exitCode, routeProofObserved });
      }
    } catch (error) {
      lease.retiring = true;
      await stopConfinedBrowser(status, lease, closeArgs, cleanupOptions).catch(() => {
        emitDiagnostic({ level: 'warn', phase: 'confined_browser_proof_cleanup_unconfirmed' });
      });
      throw error;
    }
    return await spawnManagedAgentBrowser(status, args, options, proxy.url);
  }
  const lease = confinedLease(key, false);
  if (lease.retiring) throw unconfinedBrowserError();
  return await spawnManagedAgentBrowser(status, args, options, (await lease.proxy).url);
}

export function assertManagedAgentBrowserNetworkPolicy(
  args: readonly string[],
  publicNetworkOnly: true | undefined,
  session?: string,
): void {
  if (!publicNetworkOnly || args[0] === 'close') return;
  if (!session || !CONFINED_BROWSER_HOST_PLATFORMS.has(hostPlatform()))
    throw unconfinedBrowserError();
}

function unconfinedBrowserError(proof?: {
  routeProofExitCode: number;
  routeProofObserved: boolean;
}): AppError {
  return new AppError(
    'UNSUPPORTED_OPERATION',
    'Remote web browser network access is unavailable.',
    {
      reason: AGENT_BROWSER_REFUSAL_REASONS.remoteNetworkUnenforced.reason,
      retriable: false,
      ...proof,
    },
  );
}

function confinedLease(key: string, start: boolean): ConfinedBrowserLease {
  const proxies = confinedProxies();
  let lease = proxies.get(key);
  if (!lease && start) {
    const proxy = startPublicNetworkProxy({ currentHostInterfaces: currentHostNetworkInterfaces });
    const started = { proxy, retiring: false };
    proxies.set(key, started);
    void proxy.catch(() => {
      if (proxies.get(key) === started) proxies.delete(key);
    });
    lease = started;
  }
  if (!lease) throw unconfinedBrowserError();
  return lease;
}

async function stopConfinedBrowser(
  status: AgentBrowserToolStatus,
  lease: ConfinedBrowserLease,
  args: readonly string[],
  options: ManagedAgentBrowserRunOptions,
): Promise<ExecResult> {
  const interpretClose = options.interpretClose;
  if (!interpretClose) throw unconfinedBrowserError();
  if (lease.stopping) return await lease.stopping;
  clearTimeout(lease.retry);
  lease.retry = undefined;
  lease.retiring = true;
  const proxies = confinedProxies();
  lease.stopping = confirmConfinedBrowserStop(status, lease, args, { ...options, interpretClose });
  try {
    const result = await lease.stopping;
    if (proxies.get(status.socketDir) === lease) proxies.delete(status.socketDir);
    return result;
  } catch (error) {
    if (proxies.get(status.socketDir) === lease) {
      lease.retry = setTimeout(() => {
        void stopConfinedBrowser(status, lease, args, confinedCleanupOptions(options)).catch(
          () => undefined,
        );
      }, CONFINED_BROWSER_CLEANUP_RETRY_MS).unref();
    }
    throw error;
  } finally {
    lease.stopping = undefined;
  }
}

function confinedCleanupOptions(
  options: ManagedAgentBrowserRunOptions,
): ManagedAgentBrowserRunOptions {
  return {
    host: options.host,
    session: options.session,
    interpretClose: options.interpretClose,
    allowFailure: options.allowFailure,
    timeoutMs: CONFINED_BROWSER_CLEANUP_TIMEOUT_MS,
  };
}

async function confirmConfinedBrowserStop(
  status: AgentBrowserToolStatus,
  lease: ConfinedBrowserLease,
  args: readonly string[],
  options: ManagedAgentBrowserRunOptions & {
    interpretClose: NonNullable<ManagedAgentBrowserRunOptions['interpretClose']>;
  },
): Promise<ExecResult> {
  const proxy = await lease.proxy;
  const result = await spawnManagedAgentBrowser(status, args, options, proxy.url);
  const data = options.interpretClose(result, args);
  if (result.exitCode !== 0 || readProperty(data, 'closed') !== true) {
    throw new AppError('COMMAND_FAILED', 'agent-browser did not confirm browser shutdown', {
      cmd: AGENT_BROWSER,
      args,
      hint: 'Retry close after the managed backend can close the browser session.',
    });
  }
  await proxy.close();
  return result;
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
  publicNetworkOnly?: true;
  session?: string;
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
  const status: AgentBrowserToolStatus = {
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
  if (!options.publicNetworkOnly) return status;
  if (!options.session) throw unconfinedBrowserError();
  const key = crypto.createHash('sha256').update(options.session).digest('hex').slice(0, 12);
  const namespace = path.join('confined', CONFINED_RUNTIME_ID, key);
  const socketKey = crypto
    .createHash('sha256')
    .update(status.stateDir)
    .update(CONFINED_RUNTIME_ID)
    .update(options.session)
    .digest('hex')
    .slice(0, 16);
  return {
    ...status,
    publicNetworkOnly: true,
    homeDir: path.join(status.homeDir, namespace),
    runtimeHomeDir: path.join(status.runtimeHomeDir, namespace),
    socketDir: path.join(
      hostPlatform() === 'win32' ? path.dirname(status.socketDir) : '/tmp',
      'adwc',
      socketKey,
    ),
  };
}

// `node <entry>`, never the `node_modules/.bin` shim: that shim is a `.cmd` on
// Windows, which spawn refuses without a shell since CVE-2024-27980 (#2022).
async function spawnManagedAgentBrowser(
  status: AgentBrowserToolStatus,
  args: readonly string[],
  options: Omit<ManagedAgentBrowserRunOptions, 'stateDir'>,
  proxyUrl?: string,
): Promise<ExecResult> {
  if (!status.entryScript) throw missingManagedToolError(status);
  return await runCmd(hostNodeExecutablePath(), [status.entryScript, ...args], {
    allowFailure: options.allowFailure,
    env: managedAgentBrowserEnv(status, options.host.env, proxyUrl, args[0] !== 'close'),
    ...(status.publicNetworkOnly ? { cwd: status.homeDir } : {}),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    stdin: options.stdin,
  });
}

function managedAgentBrowserEnv(
  status: AgentBrowserToolStatus,
  env: NodeJS.ProcessEnv,
  proxyUrl?: string,
  launchBrowser = true,
): NodeJS.ProcessEnv {
  ensureHostDirectorySync(status.homeDir);
  if (status.publicNetworkOnly && launchBrowser) ensureConfinedBrowserBinary(status);
  ensureRuntimeHomeDir(status);
  ensureHostDirectorySync(status.socketDir);
  const inherited = status.publicNetworkOnly
    ? Object.fromEntries(
        ['PATH', 'Path', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'WINDIR', 'XDG_RUNTIME_DIR']
          .filter((key) => env[key] !== undefined)
          .map((key) => [key, env[key]]),
      )
    : env;
  return {
    ...inherited,
    HOME: status.runtimeHomeDir,
    AGENT_BROWSER_SOCKET_DIR: status.socketDir,
    AGENT_BROWSER_IDLE_TIMEOUT_MS: String(resolveAgentBrowserIdleTimeoutMs(env)),
    AGENT_BROWSER_ARGS: appendAgentDeviceChromeArgs(
      proxyUrl
        ? '--disable-quic,--webrtc-ip-handling-policy=disable_non_proxied_udp'
        : inherited.AGENT_BROWSER_ARGS,
      status,
    ),
    ...(proxyUrl
      ? { AGENT_BROWSER_PROXY: proxyUrl, AGENT_BROWSER_PROXY_BYPASS: '<-loopback>' }
      : {}),
  };
}

function ensureConfinedBrowserBinary(status: AgentBrowserToolStatus): void {
  const source = path.join(status.installDir, 'home', '.agent-browser', 'browsers');
  const target = path.join(status.homeDir, '.agent-browser', 'browsers');
  if (!hostFileStatSync(source).isDirectory()) throw unconfinedBrowserError();
  ensureHostDirectorySync(path.dirname(target));
  try {
    const existing = hostFileLstatSync(target);
    if (existing.isSymbolicLink() && readHostSymbolicLinkSync(target) === source) return;
    throw unconfinedBrowserError();
  } catch (error) {
    if (!isNoEntryError(error)) throw error;
  }
  createHostDirectoryLinkSync(source, target);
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
