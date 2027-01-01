// The result PAYLOADS are declared in contracts/metro.ts so the public API can name them
// without depending on this zone; re-exported here for existing consumers.
export type { PrepareMetroRuntimeResult, ReloadMetroResult } from '@agent-device/contracts/remote';
import type {
  MetroBridgeScope,
  MetroPrepareKind,
  PrepareMetroRuntimeResult,
  ReloadMetroResult,
  ResolvedMetroKind,
} from '@agent-device/contracts/remote';
import fs from 'node:fs';
import path from 'node:path';
import { runCmdSync, runCmdDetached } from '@agent-device/host-kit/command';
import {
  confirmedProcessStopDetails,
  describeUnconfirmedProcessStop,
  PROCESS_STOP_REASONS,
  readConfirmedProcessStopDetails,
  readProcessStartTime,
  stopProcessAndConfirmExit,
  type ConfirmedProcessStop,
} from '@agent-device/host-kit/process';
import { Deadline, sleep } from '@agent-device/host-kit/retry';
import { admitCredentialDestination } from '@agent-device/host-kit/credential-admission';
import { ensureMetroCompanion } from '../companion/client-metro-companion.ts';
import type {
  MetroBridgeDescriptor,
  MetroBridgeResult,
  MetroBridgeRuntimePayload,
  MetroRuntimeHints,
} from './metro-types.ts';
import type {
  EnvSource,
  MetroBridgeRequestError,
  MetroProcessResult,
  MetroProcessState,
  PackageManagerConfig,
  ProxyBridgeRequestOptions,
  RepackBundlerKind,
  ResolvedMetroPrepareSettings,
} from './client-metro-types.ts';
import { AppError, asAppError } from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

import { resolveUserPath } from '@agent-device/host-kit/path-resolution';

import {
  detectProjectRuntimeKindFromPackageJson,
  readProjectPackageJson,
  type PackageJsonShape,
} from '@agent-device/host-kit/project-runtime';
import { normalizeBaseUrl } from './base-url.ts';
import { buildBundleUrl } from './bundle-url.ts';
import {
  EXPO_VIRTUAL_ENTRY_BUNDLE_PATH,
  buildMetroReloadEndpoints,
  isMetroTargetBound,
  namesDevServer,
  parsePort,
  resolveMetroReloadEndpoints,
  type MetroReloadEndpoints,
} from './metro-reload-endpoints.ts';
import { hasNoConnectedApp } from './metro-app-connection.ts';
import {
  METRO_RELOAD_REASONS,
  probeProjectMetro,
  resolveMetroReloadServerUrl,
  type MetroAppTarget,
} from './metro-dev-server-discovery.ts';
const METRO_TERM_TIMEOUT_MS = 1_000;
const METRO_KILL_TIMEOUT_MS = 1_000;

export type { MetroBridgeScope } from '@agent-device/contracts/remote';
export type PrepareMetroRuntimeOptions = {
  projectRoot?: string;
  kind?: MetroPrepareKind;
  metroPort?: number | string;
  listenHost?: string;
  statusHost?: string;
  publicBaseUrl?: string;
  proxyBaseUrl?: string;
  proxyBearerToken?: string;
  bridgeScope?: MetroBridgeScope;
  launchUrl?: string;
  companionProfileKey?: string;
  companionConsumerKey?: string;
  startupTimeoutMs?: number | string;
  probeTimeoutMs?: number | string;
  reuseExisting?: boolean;
  installDependenciesIfNeeded?: boolean;
  runtimeFilePath?: string;
  logPath?: string;
  env?: EnvSource;
};

export type ReloadMetroOptions = {
  metroHost?: string;
  metroPort?: number | string;
  bundleUrl?: string;
  runtime?: MetroRuntimeHints;
  timeoutMs?: number | string;
  /** The host the reload runs on: where a local dev server, or a simulator's app, gets read. */
  host?: HostEnvironment;
  /** The session's app, when the caller knows it: the signal a local reload checks first. */
  app?: MetroAppTarget;
  /** The project whose dev server a local search matches; defaults to the host's working directory. */
  projectRoot?: string;
};

function normalizeOptionalBaseUrl(input: unknown): string {
  return typeof input === 'string' && input.trim() ? normalizeBaseUrl(input.trim()) : '';
}

function normalizeOptionalString(input: unknown): string | undefined {
  return typeof input === 'string' && input.trim() ? input.trim() : undefined;
}

function resolvePath(inputPath: string, env: EnvSource, cwd: string): string {
  return resolveUserPath(inputPath, { env, cwd });
}

function fileExists(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function directoryExists(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function readPackageJson(projectRoot: string): PackageJsonShape {
  const packageJsonPath = path.join(projectRoot, 'package.json');
  const packageJson = readProjectPackageJson(projectRoot);
  if (!packageJson) {
    throw new AppError('INVALID_ARGS', `package.json not found at ${packageJsonPath}`);
  }
  return packageJson;
}

// Nearest lockfile walking up from projectRoot wins (workspace monorepos keep it at the repo
// root); the walk is bounded at the nearest .git entry.
const LOCKFILE_PACKAGE_MANAGERS: ReadonlyArray<{ file: string; command: string }> = [
  { file: 'pnpm-lock.yaml', command: 'pnpm' },
  { file: 'yarn.lock', command: 'yarn' },
  { file: 'bun.lock', command: 'bun' },
  { file: 'bun.lockb', command: 'bun' },
  { file: 'package-lock.json', command: 'npm' },
];

function findLockfilePackageManager(startDir: string): PackageManagerConfig | null {
  let dir = startDir;
  for (;;) {
    for (const { file, command } of LOCKFILE_PACKAGE_MANAGERS) {
      if (fileExists(path.join(dir, file))) {
        return { command, installArgs: ['install'] };
      }
    }
    // .git may be a directory (regular clone) or a file (worktree); either marks the repo root.
    if (fileExists(path.join(dir, '.git'))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function detectPackageManager(projectRoot: string): PackageManagerConfig {
  return findLockfilePackageManager(projectRoot) ?? { command: 'npm', installArgs: ['install'] };
}

function detectMetroKind(
  packageJson: PackageJsonShape,
  requestedKind: MetroPrepareKind,
): ResolvedMetroKind {
  if (requestedKind !== 'auto') {
    return requestedKind;
  }

  const detected = detectProjectRuntimeKindFromPackageJson(packageJson);
  if (detected === 'expo' || detected === 'repack') return detected;
  return 'react-native';
}

function hasPackageDependency(packageJson: PackageJsonShape, dependencyName: string): boolean {
  const dependencies = {
    ...(packageJson.dependencies ?? {}),
    ...(packageJson.devDependencies ?? {}),
  };
  return typeof dependencies[dependencyName] === 'string';
}

function hasBundlerConfig(projectRoot: string, basename: RepackBundlerKind): boolean {
  return ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].some((extension) =>
    fileExists(path.join(projectRoot, `${basename}.config.${extension}`)),
  );
}

function detectRepackBundler(
  projectRoot: string,
  packageJson: PackageJsonShape,
): RepackBundlerKind {
  if (hasBundlerConfig(projectRoot, 'rspack')) return 'rspack';
  if (hasBundlerConfig(projectRoot, 'webpack')) return 'webpack';
  if (hasPackageDependency(packageJson, '@rspack/core')) return 'rspack';
  if (hasPackageDependency(packageJson, 'webpack')) return 'webpack';
  return 'rspack';
}

function parseTimeout(
  value: number | string | undefined,
  fallback: number,
  minimum: number,
): number {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed)) {
    return fallback;
  }
  return Math.max(parsed, minimum);
}

function metroBundleEntryPath(kind: ResolvedMetroKind): string {
  return kind === 'expo' ? EXPO_VIRTUAL_ENTRY_BUNDLE_PATH : 'index.bundle';
}

function buildMetroRuntimeHints(
  baseUrl: string,
  platform: 'ios' | 'android',
  kind: ResolvedMetroKind,
): MetroRuntimeHints {
  return {
    platform,
    bundleUrl: buildBundleUrl(baseUrl, platform, metroBundleEntryPath(kind)),
  };
}

function normalizeProxyRuntimeHints(
  value: MetroBridgeRuntimePayload | undefined,
  platform: 'ios' | 'android',
): MetroRuntimeHints {
  return {
    platform,
    metroHost: normalizeOptionalString(value?.metro_host),
    metroPort: value?.metro_port,
    bundleUrl: normalizeOptionalString(value?.metro_bundle_url),
    launchUrl: normalizeOptionalString(value?.launch_url),
  };
}

function installDependenciesIfNeeded(
  projectRoot: string,
  env: EnvSource,
): { installed: boolean; packageManager?: string } {
  if (directoryExists(path.join(projectRoot, 'node_modules'))) {
    return { installed: false };
  }

  const packageManager = detectPackageManager(projectRoot);
  try {
    runCmdSync(packageManager.command, packageManager.installArgs, {
      cwd: projectRoot,
      env,
    });
  } catch (error) {
    throw wrapDependencyInstallError(error, packageManager);
  }
  return { installed: true, packageManager: packageManager.command };
}

function wrapDependencyInstallError(
  error: unknown,
  packageManager: PackageManagerConfig,
): AppError {
  const appErr = asAppError(error);
  const hint =
    `Dependency install failed using detected package manager "${packageManager.command}". ` +
    'If dependencies are already installed (for example via a monorepo root install), pass ' +
    '--no-install-deps to skip this step, or install manually with ' +
    `"${packageManager.command} ${packageManager.installArgs.join(' ')}" from the project root.`;
  return new AppError(
    appErr.code,
    appErr.message,
    { ...(appErr.details ?? {}), hint, packageManager: packageManager.command },
    appErr,
  );
}

async function fetchText(
  url: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; body: string } | 'timed-out'> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      ok: response.ok,
      status: response.status,
      body: await response.text(),
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      return 'timed-out';
    }
    throw error;
  }
}

function metroStartArgs({
  kind,
  repackBundler,
  metroPort,
  listenHost,
}: ResolvedMetroPrepareSettings): string[] {
  const port = String(metroPort);
  if (kind === 'expo') return ['expo', 'start', '--host', 'lan', '--port', port];
  const command =
    kind === 'repack' ? (repackBundler === 'webpack' ? 'webpack-start' : 'rspack-start') : 'start';
  return ['react-native', command, '--host', listenHost, '--port', port];
}

function startMetroProcess(settings: ResolvedMetroPrepareSettings): MetroProcessResult {
  const { projectRoot, logPath, env } = settings;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, 'a');
  let pid = 0;
  try {
    // cwd is --project-root; monorepo-root module resolution beyond that is Expo's own behavior.
    pid = runCmdDetached('npx', metroStartArgs(settings), {
      cwd: projectRoot,
      env,
      stdio: ['ignore', logFd, logFd],
    });
  } finally {
    fs.closeSync(logFd);
  }

  if (!Number.isInteger(pid) || pid <= 0) {
    throw new AppError(
      'COMMAND_FAILED',
      'Failed to start React Native dev server. Expected a detached child PID.',
    );
  }

  return {
    pid,
    startTime: readProcessStartTime(pid) ?? undefined,
  };
}

/**
 * Readiness failure, carrying what the cleanup proved: a dev server still live afterwards names its
 * pid, signal and typed `details.reason`, so the user learns what still holds the port.
 */
function metroStartupFailure(
  statusUrl: string,
  settings: ResolvedMetroPrepareSettings,
  pid: number,
  stop: ConfirmedProcessStop | { throws: unknown },
): AppError {
  const message = `React Native dev server did not become ready at ${statusUrl} within ${settings.startupTimeoutMs}ms. Check ${settings.logPath}.`;
  // Cleanup stays best effort: an unclassifiable fault travels as the cause, not as the failure.
  if ('throws' in stop)
    return new AppError('COMMAND_FAILED', message, { logPath: settings.logPath }, stop.throws);
  if (stop.status === 'stopped')
    return new AppError('COMMAND_FAILED', message, { logPath: settings.logPath });
  const kept =
    stop.reason === PROCESS_STOP_REASONS.identityUnverified.reason
      ? describeUnconfirmedProcessStop(pid, 'the process this run started')
      : `pid ${pid} is still running${
          stop.reason === PROCESS_STOP_REASONS.signalFailed.reason
            ? ` and refused ${stop.signal} (${stop.errno})`
            : ''
        }`;
  return new AppError('COMMAND_FAILED', `${message} Dev server ${kept}; stop it before retrying.`, {
    logPath: settings.logPath,
    ...confirmedProcessStopDetails(stop, pid),
  });
}

function createProxyHeaders(baseUrl: string, bearerToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${bearerToken}`,
    'Content-Type': 'application/json',
    ...(baseUrl.includes('ngrok') ? { 'ngrok-skip-browser-warning': '1' } : {}),
  };
}

function createMetroBridgeRequestError(
  message: string,
  retryable: boolean,
): MetroBridgeRequestError {
  const error = new AppError('COMMAND_FAILED', message) as MetroBridgeRequestError;
  error.retryable = retryable;
  return error;
}

function isRetryableBridgeHttpFailure(statusCode: number, responsePayload: unknown): boolean {
  if (statusCode >= 500 || statusCode === 408 || statusCode === 425 || statusCode === 429) {
    return true;
  }
  const responseText = JSON.stringify(responsePayload);
  if (responseText.includes('Metro companion is not connected')) {
    return true;
  }
  return false;
}

function isRetryableBridgeError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'retryable' in error &&
    (error as MetroBridgeRequestError).retryable === true,
  );
}

async function configureMetroBridge(input: ProxyBridgeRequestOptions): Promise<MetroBridgeResult> {
  let response: Response;

  try {
    response = await fetch(`${input.baseUrl}/api/metro/bridge`, {
      method: 'POST',
      headers: createProxyHeaders(input.baseUrl, input.bearerToken),
      body: JSON.stringify({
        ...input.scope,
        ...(input.runtime ? { ios_runtime: input.runtime } : {}),
        timeout_ms: input.timeoutMs,
      }),
      signal: AbortSignal.timeout(input.timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw createMetroBridgeRequestError(
        `/api/metro/bridge timed out after ${input.timeoutMs}ms calling ${input.baseUrl}/api/metro/bridge`,
        true,
      );
    }
    throw createMetroBridgeRequestError(
      error instanceof Error ? error.message : String(error),
      true,
    );
  }

  const responseText = await response.text();
  const responsePayload = parseMetroBridgeResponsePayload(
    responseText,
    response.status,
    input.baseUrl,
  );

  if (!response.ok) {
    throw createMetroBridgeRequestError(
      `/api/metro/bridge failed (${response.status}): ${JSON.stringify(responsePayload)}`,
      isRetryableBridgeHttpFailure(response.status, responsePayload),
    );
  }

  return normalizeMetroBridgeResponsePayload(responsePayload);
}

function parseMetroBridgeResponsePayload(
  responseText: string,
  statusCode: number,
  baseUrl: string,
): Record<string, unknown> {
  if (!responseText) return {};
  try {
    const parsed = JSON.parse(responseText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    const snippet = responseText.slice(0, 200);
    const detail = error instanceof Error ? error.message : String(error);
    throw createMetroBridgeRequestError(
      `/api/metro/bridge returned invalid JSON (${statusCode}) from ${baseUrl}: ${detail}. body=${JSON.stringify(snippet)}`,
      isRetryableBridgeHttpFailure(statusCode, responseText),
    );
  }
}

function normalizeBridgeResponse(response: MetroBridgeDescriptor): MetroBridgeResult {
  return {
    enabled: response.enabled,
    baseUrl: response.base_url,
    statusUrl: response.status_url ?? '',
    bundleUrl: response.bundle_url ?? '',
    iosRuntime: normalizeProxyRuntimeHints(response.ios_runtime, 'ios'),
    androidRuntime: normalizeProxyRuntimeHints(response.android_runtime, 'android'),
    upstream: {
      bundleUrl: response.upstream.bundle_url ?? '',
      host: response.upstream.host ?? '',
      port: response.upstream.port ?? 0,
      statusUrl: response.upstream.status_url ?? '',
    },
    probe: {
      reachable: response.probe.reachable,
      statusCode: response.probe.status_code,
      latencyMs: response.probe.latency_ms,
      detail: response.probe.detail,
    },
  };
}

function normalizeMetroBridgeResponsePayload(
  responsePayload: Record<string, unknown>,
): MetroBridgeResult {
  const descriptor = responsePayload.data ?? responsePayload;
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw createMetroBridgeRequestError(
      '/api/metro/bridge returned malformed descriptor: Expected a JSON object.',
      false,
    );
  }
  try {
    return normalizeBridgeResponse(descriptor as MetroBridgeDescriptor);
  } catch (error) {
    throw createMetroBridgeRequestError(
      `/api/metro/bridge returned malformed descriptor: ${error instanceof Error ? error.message : String(error)}`,
      false,
    );
  }
}

function describeBridgeFailure(
  baseUrl: string,
  bridgeError: string | null,
  bridge: MetroBridgeResult | null,
  initialBridgeError?: string | null,
  companionLogPath?: string,
): string {
  const parts = [
    `Metro bridge is required for this run but could not be configured via ${baseUrl}/api/metro/bridge.`,
  ];

  if (bridgeError) {
    parts.push(`bridgeError=${bridgeError}`);
  }
  if (bridge?.probe.reachable === false) {
    parts.push(
      `bridgeProbe=${bridge.probe.detail || `unreachable (status ${bridge.probe.statusCode || 0})`}`,
    );
  }
  if (initialBridgeError && initialBridgeError !== bridgeError) {
    parts.push(`initialBridgeError=${initialBridgeError}`);
  }
  if (companionLogPath) {
    parts.push(`metroCompanionLog=${companionLogPath}`);
  }

  return parts.join(' ');
}

function requireBridgeRuntimeDescriptor(baseUrl: string, bridge: MetroBridgeResult | null): void {
  if (!bridge?.iosRuntime.bundleUrl) {
    throw new AppError(
      'COMMAND_FAILED',
      describeBridgeFailure(
        baseUrl,
        'bridge descriptor is missing ios_runtime.metro_bundle_url',
        bridge,
      ),
    );
  }
}

function resolveProxySettings(
  proxyBaseUrl: string,
  proxyBearerToken: string,
  env: EnvSource,
): {
  proxyEnabled: boolean;
  proxyBaseUrl: string;
  proxyBearerToken: string;
} {
  const proxySpecificBearerToken =
    proxyBearerToken || normalizeOptionalString(env.AGENT_DEVICE_METRO_BEARER_TOKEN) || '';
  const resolvedProxyBearerToken =
    proxySpecificBearerToken ||
    (proxyBaseUrl ? normalizeOptionalString(env.AGENT_DEVICE_DAEMON_AUTH_TOKEN) || '' : '');
  if (proxyBaseUrl && !resolvedProxyBearerToken) {
    throw new AppError(
      'INVALID_ARGS',
      'metro prepare requires proxy auth when --proxy-base-url is provided. Pass --bearer-token or set AGENT_DEVICE_METRO_BEARER_TOKEN or AGENT_DEVICE_DAEMON_AUTH_TOKEN.',
    );
  }
  if (!proxyBaseUrl && proxySpecificBearerToken) {
    throw new AppError(
      'INVALID_ARGS',
      'metro prepare requires --proxy-base-url when proxy auth is provided.',
    );
  }
  return {
    proxyEnabled: Boolean(proxyBaseUrl && resolvedProxyBearerToken),
    proxyBaseUrl,
    proxyBearerToken: resolvedProxyBearerToken,
  };
}

function requireBridgeScope(scope: MetroBridgeScope | undefined): MetroBridgeScope {
  if (!scope?.tenantId || !scope.runId || !scope.leaseId) {
    throw new AppError(
      'INVALID_ARGS',
      'metro prepare with proxy requires tenantId, runId, and leaseId bridge scope.',
    );
  }
  return scope;
}

function requireMetroBaseUrl(publicBaseUrl: string, proxyBaseUrl: string): void {
  if (publicBaseUrl || proxyBaseUrl) {
    return;
  }
  throw new AppError(
    'INVALID_ARGS',
    'metro prepare requires --public-base-url <url> or --proxy-base-url <url>.',
  );
}

function resolveMetroRuntimeFilePath(
  input: PrepareMetroRuntimeOptions,
  env: EnvSource,
  cwd: string,
): string | null {
  return input.runtimeFilePath ? resolvePath(input.runtimeFilePath, env, cwd) : null;
}

function resolveMetroLogPath(
  input: PrepareMetroRuntimeOptions,
  env: EnvSource,
  cwd: string,
  projectRoot: string,
): string {
  return resolvePath(
    input.logPath ?? path.join(projectRoot, '.agent-device', 'metro.log'),
    env,
    cwd,
  );
}

function resolveMetroPrepareSettings(
  input: PrepareMetroRuntimeOptions,
  host: HostEnvironment,
): ResolvedMetroPrepareSettings {
  const env = input.env ?? host.env;
  const cwd = host.cwd;
  const projectRoot = resolvePath(input.projectRoot ?? cwd, env, cwd);
  const requestedKind = input.kind ?? 'auto';
  let packageJson: PackageJsonShape | null = null;
  let kind: ResolvedMetroKind;
  if (requestedKind === 'auto') {
    packageJson = readPackageJson(projectRoot);
    kind = detectMetroKind(packageJson, requestedKind);
  } else {
    kind = requestedKind;
  }
  let repackBundler: RepackBundlerKind | null = null;
  if (kind === 'repack') {
    packageJson ??= readPackageJson(projectRoot);
    repackBundler = detectRepackBundler(projectRoot, packageJson);
  }
  const publicBaseUrl = normalizeOptionalBaseUrl(input.publicBaseUrl);
  const proxyBaseUrlInput = normalizeOptionalBaseUrl(input.proxyBaseUrl);
  requireMetroBaseUrl(publicBaseUrl, proxyBaseUrlInput);

  const { proxyEnabled, proxyBaseUrl, proxyBearerToken } = resolveProxySettings(
    proxyBaseUrlInput,
    normalizeOptionalString(input.proxyBearerToken) ?? '',
    env,
  );
  // The bearer goes to this URL. `input.env` does not decide the transport; the host does.
  if (proxyEnabled) admitCredentialDestination(proxyBaseUrl, host.env);

  return {
    env,
    cwd,
    projectRoot,
    kind,
    repackBundler,
    metroPort: parsePort(input.metroPort ?? 8081, 8081),
    listenHost: normalizeOptionalString(input.listenHost) ?? '0.0.0.0',
    statusHost: normalizeOptionalString(input.statusHost) ?? '127.0.0.1',
    publicBaseUrl,
    proxyBaseUrl,
    proxyBearerToken,
    bridgeScope: proxyEnabled ? requireBridgeScope(input.bridgeScope) : null,
    startupTimeoutMs: parseTimeout(input.startupTimeoutMs, 180_000, 30_000),
    probeTimeoutMs: parseTimeout(input.probeTimeoutMs, 10_000, 1_000),
    reuseExisting: input.reuseExisting ?? true,
    installProjectDeps: input.installDependenciesIfNeeded ?? true,
    runtimeFilePath: resolveMetroRuntimeFilePath(input, env, cwd),
    logPath: resolveMetroLogPath(input, env, cwd, projectRoot),
  };
}

async function configureMetroBridgeUntilReady(options: {
  baseUrl: string;
  bearerToken: string;
  scope: MetroBridgeScope;
  runtime?: MetroBridgeRuntimePayload;
  probeTimeoutMs: number;
  startupTimeoutMs: number;
  initialBridgeError?: string | null;
  companionLogPath?: string;
}): Promise<MetroBridgeResult> {
  const deadline = Date.now() + options.startupTimeoutMs;
  let lastBridge: MetroBridgeResult | null = null;
  let lastBridgeError: string | null = null;

  while (Date.now() < deadline) {
    try {
      const bridge = await configureMetroBridge({
        baseUrl: options.baseUrl,
        bearerToken: options.bearerToken,
        scope: options.scope,
        runtime: options.runtime,
        timeoutMs: options.probeTimeoutMs,
      });
      if (bridge.probe.reachable !== false) {
        return bridge;
      }
      lastBridge = bridge;
      lastBridgeError = null;
    } catch (error) {
      lastBridgeError = error instanceof Error ? error.message : String(error);
      if (!isRetryableBridgeError(error)) {
        throw new AppError(
          'COMMAND_FAILED',
          describeBridgeFailure(
            options.baseUrl,
            lastBridgeError,
            lastBridge,
            options.initialBridgeError,
            options.companionLogPath,
          ),
          undefined,
          error,
        );
      }
    }

    const sleepMs = Math.min(1_000, Math.max(deadline - Date.now(), 0));
    if (sleepMs > 0) {
      await sleep(sleepMs);
    }
  }

  throw new AppError(
    'COMMAND_FAILED',
    describeBridgeFailure(
      options.baseUrl,
      lastBridgeError,
      lastBridge,
      options.initialBridgeError,
      options.companionLogPath,
    ),
  );
}

async function ensureMetroProcessReady(
  settings: ResolvedMetroPrepareSettings,
): Promise<MetroProcessState> {
  const statusUrl = `http://${settings.statusHost}:${settings.metroPort}/status`;
  const url = new URL(statusUrl);
  const { projectRoot, probeTimeoutMs, startupTimeoutMs } = settings;
  const running = await probeProjectMetro(url, projectRoot, probeTimeoutMs);
  if (running && settings.reuseExisting) {
    return { started: false, reused: true, pid: 0, statusUrl };
  }

  const startedProcess = startMetroProcess(settings);
  let failure: unknown;
  try {
    const deadline = Deadline.fromTimeoutMs(startupTimeoutMs);
    while (!deadline.isExpired()) {
      const timeout = Math.min(probeTimeoutMs, Math.max(1, deadline.remainingMs()));
      if (await probeProjectMetro(url, projectRoot, timeout, 'owned-startup')) {
        return { started: true, reused: false, pid: startedProcess.pid, statusUrl };
      }
      const delay = Math.min(500, deadline.remainingMs());
      if (delay > 0) await sleep(delay);
    }
  } catch (error) {
    failure = error;
  }

  // The recorded start time is what keeps this from signaling whatever process inherits the pid
  // after a slow readiness timeout.
  const stop = await stopProcessAndConfirmExit(
    { pid: startedProcess.pid, identity: { startTime: startedProcess.startTime } },
    {
      termTimeoutMs: METRO_TERM_TIMEOUT_MS,
      killTimeoutMs: METRO_KILL_TIMEOUT_MS,
    },
  ).catch((error: unknown) => ({ throws: error }));
  if (failure) throw failure;
  throw metroStartupFailure(statusUrl, settings, startedProcess.pid, stop);
}

async function configureProxyBridgeForRuntime(
  input: PrepareMetroRuntimeOptions,
  settings: ResolvedMetroPrepareSettings,
): Promise<MetroBridgeResult | null> {
  const bridgeScope = settings.bridgeScope;
  if (!bridgeScope) {
    return null;
  }

  let bridge: MetroBridgeResult | null = null;
  let initialBridgeError: string | null = null;
  try {
    bridge = await configureMetroBridge({
      baseUrl: settings.proxyBaseUrl,
      bearerToken: settings.proxyBearerToken,
      scope: bridgeScope,
      timeoutMs: settings.probeTimeoutMs,
    });
  } catch (error) {
    if (!isRetryableBridgeError(error)) {
      throw error;
    }
    initialBridgeError = error instanceof Error ? error.message : String(error);
  }

  if (!bridge || bridge.probe.reachable === false) {
    bridge = await configureProxyBridgeViaCompanion(
      input,
      settings,
      bridgeScope,
      bridge,
      initialBridgeError,
    );
  }

  requireBridgeRuntimeDescriptor(settings.proxyBaseUrl, bridge);
  return bridge;
}

async function configureProxyBridgeViaCompanion(
  input: PrepareMetroRuntimeOptions,
  settings: ResolvedMetroPrepareSettings,
  bridgeScope: MetroBridgeScope,
  bridge: MetroBridgeResult | null,
  initialBridgeError: string | null,
): Promise<MetroBridgeResult> {
  let companionLogPath: string | undefined;
  try {
    const companion = await ensureMetroCompanion({
      projectRoot: settings.projectRoot,
      serverBaseUrl: settings.proxyBaseUrl,
      bearerToken: settings.proxyBearerToken,
      bridgeScope,
      localBaseUrl: `http://${settings.statusHost}:${settings.metroPort}`,
      launchUrl: normalizeOptionalString(input.launchUrl),
      profileKey: normalizeOptionalString(input.companionProfileKey),
      consumerKey: normalizeOptionalString(input.companionConsumerKey),
      env: settings.env,
      cwd: settings.cwd,
    });
    companionLogPath = companion.logPath;
  } catch (error) {
    // The wrapper flattens the cause into an undispatchable `bridgeError=`, so the verdict travels
    // in `details`. Only the verdict: the companion's own log path and advice describe a surface
    // this caller did not ask about, and would outrank this command's own `details`.
    throw new AppError(
      'COMMAND_FAILED',
      describeBridgeFailure(
        settings.proxyBaseUrl,
        error instanceof Error ? error.message : String(error),
        bridge,
        initialBridgeError,
      ),
      error instanceof AppError ? readConfirmedProcessStopDetails(error.details) : undefined,
      error,
    );
  }

  try {
    return await configureMetroBridgeUntilReady({
      baseUrl: settings.proxyBaseUrl,
      bearerToken: settings.proxyBearerToken,
      scope: bridgeScope,
      probeTimeoutMs: settings.probeTimeoutMs,
      startupTimeoutMs: settings.startupTimeoutMs,
      initialBridgeError,
      companionLogPath,
    });
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}

function buildBaseRuntimeHints(
  publicBaseUrl: string,
  kind: ResolvedMetroKind,
): {
  baseIosRuntime: MetroRuntimeHints;
  baseAndroidRuntime: MetroRuntimeHints;
} {
  return {
    baseIosRuntime: publicBaseUrl
      ? buildMetroRuntimeHints(publicBaseUrl, 'ios', kind)
      : { platform: 'ios' as const },
    baseAndroidRuntime: publicBaseUrl
      ? buildMetroRuntimeHints(publicBaseUrl, 'android', kind)
      : { platform: 'android' as const },
  };
}

function writeMetroRuntimeFile(
  runtimeFilePath: string | null,
  result: PrepareMetroRuntimeResult,
): void {
  if (!runtimeFilePath) {
    return;
  }
  fs.mkdirSync(path.dirname(runtimeFilePath), { recursive: true });
  fs.writeFileSync(runtimeFilePath, JSON.stringify(result, null, 2));
}

export async function prepareMetroRuntime(
  input: PrepareMetroRuntimeOptions,
  host: HostEnvironment,
): Promise<PrepareMetroRuntimeResult> {
  const settings = resolveMetroPrepareSettings(input, host);
  const dependencyInstall = settings.installProjectDeps
    ? installDependenciesIfNeeded(settings.projectRoot, settings.env)
    : { installed: false as const };
  const processState = await ensureMetroProcessReady(settings);
  const { baseIosRuntime, baseAndroidRuntime } = buildBaseRuntimeHints(
    settings.publicBaseUrl,
    settings.kind,
  );
  const bridge = await configureProxyBridgeForRuntime(input, settings);

  const iosRuntime = bridge?.iosRuntime ?? baseIosRuntime;
  const androidRuntime = bridge?.androidRuntime ?? baseAndroidRuntime;
  const result: PrepareMetroRuntimeResult = {
    projectRoot: settings.projectRoot,
    kind: settings.kind,
    dependenciesInstalled: dependencyInstall.installed,
    packageManager: dependencyInstall.packageManager ?? null,
    started: processState.started,
    reused: processState.reused,
    pid: processState.pid,
    logPath: settings.logPath,
    statusUrl: processState.statusUrl,
    runtimeFilePath: settings.runtimeFilePath,
    iosRuntime,
    androidRuntime,
    bridge,
  };

  writeMetroRuntimeFile(settings.runtimeFilePath, result);
  return result;
}

// An HTML document or an app manifest on a 2xx means the server has no HTTP reload route and answered
// with its fallback for the app (Expo does this), so a 200 there must not be reported as a reload.
function looksLikeAppFallbackBody(body: string): boolean {
  const head = body.trimStart().slice(0, 15).toLowerCase();
  if (head.startsWith('<!doctype') || head.startsWith('<html')) return true;
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) && 'launchAsset' in parsed;
  } catch {
    return false;
  }
}

// {"version":2,"method":"reload"} on the /message websocket is the broadcast the dev-server CLIs
// send for the `r` key; servers without an HTTP /reload route (Expo) only support this channel.
async function broadcastReloadOverMessageSocket(
  messageSocketUrl: string,
  timeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(messageSocketUrl);
    const fail = (message: string): void => {
      clearTimeout(timer);
      socket.close();
      reject(new AppError('COMMAND_FAILED', message));
    };
    const timer = setTimeout(() => {
      fail(`Timed out broadcasting reload to ${messageSocketUrl} after ${timeoutMs}ms`);
    }, timeoutMs);
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ version: 2, method: 'reload' }));
      const settle = (): void => {
        if (socket.bufferedAmount === 0) {
          clearTimeout(timer);
          socket.close();
          resolve();
          return;
        }
        setTimeout(settle, 20);
      };
      settle();
    });
    socket.addEventListener('error', () => {
      fail(`Failed to reach the dev server message socket at ${messageSocketUrl}`);
    });
  });
}

/**
 * Resolves the reload endpoints. With a `host`, an unbound target goes through discovery, which fails
 * typed rather than calling `localhost:8081`. Without one, this stays the pre-discovery behavior: the
 * address the flags and runtime hints resolve to, the default included, because a caller that names
 * no host has named no machine to look a dev server up on.
 */
async function resolveReloadEndpoints(input: ReloadMetroOptions): Promise<MetroReloadEndpoints> {
  if (!input.host) return resolveMetroReloadEndpoints(input);
  const resolved = await resolveMetroReloadServerUrl({
    metroHost: input.metroHost,
    metroPort: input.metroPort,
    bundleUrl: input.bundleUrl,
    runtime: input.runtime,
    app: input.app,
    host: input.host,
    projectRoot: input.projectRoot,
  });
  return buildMetroReloadEndpoints(resolved.serverUrl);
}

async function reloadViaMessageSocketFallback(
  reloadUrl: string,
  messageSocketUrl: string,
  timeoutMs: number,
  response: { status: number; body: string } | 'timed-out',
): Promise<ReloadMetroResult> {
  try {
    await broadcastReloadOverMessageSocket(messageSocketUrl, timeoutMs);
  } catch (error) {
    const timedOut = response === 'timed-out';
    throw new AppError(
      'COMMAND_FAILED',
      timedOut
        ? `React Native dev server reload timed out fetching ${reloadUrl} after ${timeoutMs}ms and message socket fallback failed.`
        : `React Native dev server reload failed (${response.status}).`,
      {
        reloadUrl,
        ...(timedOut
          ? { timeoutMs }
          : { status: response.status, body: response.body.slice(0, 500) }),
        messageSocketUrl,
        hint: 'Verify Metro or Re.Pack is running and the target React Native app is connected to this dev server instance.',
      },
      error instanceof Error ? error : undefined,
    );
  }
  return {
    reloaded: true,
    reloadUrl: messageSocketUrl,
    status: response === 'timed-out' ? 0 : response.status,
    body: '',
    transport: 'message-socket',
  };
}

export async function reloadMetro(input: ReloadMetroOptions = {}): Promise<ReloadMetroResult> {
  const timeoutMs = parseTimeout(input.timeoutMs, 10_000, 1_000);
  const endpoints = await resolveReloadEndpoints(input);
  const { reloadUrl, messageSocketUrl } = endpoints;
  if (await hasNoConnectedApp(endpoints)) throw noAppConnectedError(endpoints, input);
  // Expo Router with static/server web output renders /reload as a web page whose first compile
  // can exceed the timeout; fall back to /message so reload still reaches the app (an
  // unresponsive server now takes up to 2x timeoutMs to fail).
  const response = await fetchText(reloadUrl, timeoutMs);
  if (response !== 'timed-out' && response.ok && !looksLikeAppFallbackBody(response.body)) {
    return {
      reloaded: true,
      reloadUrl,
      status: response.status,
      body: response.body,
      transport: 'http',
    };
  }
  return await reloadViaMessageSocketFallback(reloadUrl, messageSocketUrl, timeoutMs, response);
}

function noAppConnectedError(endpoints: MetroReloadEndpoints, input: ReloadMetroOptions): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'No app is connected to this Metro server, so nothing was reloaded.',
    {
      reason: METRO_RELOAD_REASONS.noAppConnected.reason,
      reloadUrl: endpoints.reloadUrl,
      hint: reconnectHint(endpoints.serverUrl, input),
    },
  );
}

function reconnectHint(serverUrl: URL, input: ReloadMetroOptions): string {
  const reopen = 'Run agent-device open <app> --relaunch';
  // `open` applies the address of the session or connection again by itself.
  if (isMetroTargetBound(input) && !namesDevServer(input)) return reopen;
  const { protocol, hostname, port, pathname } = serverUrl;
  const local = protocol === 'http:' && ['localhost', '127.0.0.1'].includes(hostname);
  // A port alone leads back only to a plain local address, and only through a local daemon.
  return input.host && local && port && pathname === '/'
    ? `${reopen} --metro-port ${port}`
    : 'Open the app again with --relaunch and the same Metro address you opened it with.';
}
