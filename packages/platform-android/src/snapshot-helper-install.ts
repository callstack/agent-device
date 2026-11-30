import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';
import {
  ANDROID_HELPER_ADMISSION_REASONS,
  inspectInstalledAndroidHelper,
  installAndroidHelperPackage,
  verifyAndroidHelperApkChecksum,
} from './helper-package-install.ts';
import {
  androidAdbResultError,
  runAdbShell,
  type AndroidAdbExecutor,
  type AndroidAdbProvider,
} from './adb-executor.ts';
import type {
  AndroidSnapshotHelperArtifact,
  AndroidSnapshotHelperInstallPolicy,
  AndroidSnapshotHelperInstallResult,
} from './snapshot-helper-types.ts';
import { getLiveAndroidSnapshotHelperSession } from './snapshot-helper-session-lifecycle.ts';

const installedSnapshotHelpers = new Map<string, number>();

export function forgetAndroidSnapshotHelperInstall(options: {
  deviceKey: string;
  packageName: string;
  versionCode: number;
}): void {
  const prefix = `${options.deviceKey}\0${options.packageName}\0${options.versionCode}\0`;
  for (const cacheKey of installedSnapshotHelpers.keys()) {
    if (cacheKey.startsWith(prefix)) forgetInstalledSnapshotHelper(cacheKey);
  }
}

/** Why a snapshot capture refuses before it installs anything. */
const SNAPSHOT_HELPER_INSTALL_REASONS = {
  // A current-only check found no current helper: nothing ran, so there is nothing to recover.
  notCurrent: { reason: 'android-snapshot-helper-not-current' },
} as const satisfies ReasonTable<'android snapshot helper'>;

/** A `current-only` check found no current helper: nothing ran, so there is nothing to recover. */
export function isAndroidSnapshotHelperNotCurrentError(error: unknown): boolean {
  return asAppError(error).details?.reason === SNAPSHOT_HELPER_INSTALL_REASONS.notCurrent.reason;
}

/**
 * @internal Test isolation hook for process-global snapshot helper install cache.
 */
export function resetAndroidSnapshotHelperInstallCache(): void {
  installedSnapshotHelpers.clear();
}

function getInstallCacheKey(
  deviceKey: string | undefined,
  packageName: string,
  versionCode: number,
  sha256: string,
): string | undefined {
  return deviceKey ? `${deviceKey}\0${packageName}\0${versionCode}\0${sha256}` : undefined;
}

function rememberInstalledSnapshotHelper(
  cacheKey: string | undefined,
  installedVersionCode: number,
): void {
  if (!cacheKey) return;
  // Same-version replacement changes only the sha, so recording this helper as installed must
  // evict every other cached decision for the same device+package: a stale 'current' memo for the
  // previous binary would otherwise skip the sha re-inspection after the swap.
  const [deviceKey, packageName] = cacheKey.split('\0');
  const prefix = `${deviceKey}\0${packageName}\0`;
  for (const key of installedSnapshotHelpers.keys()) {
    if (key !== cacheKey && key.startsWith(prefix)) installedSnapshotHelpers.delete(key);
  }
  installedSnapshotHelpers.set(cacheKey, installedVersionCode);
}

function forgetInstalledSnapshotHelper(cacheKey: string | undefined): void {
  if (cacheKey) {
    installedSnapshotHelpers.delete(cacheKey);
  }
}

async function inspectCachedSnapshotHelper(options: {
  installCacheKey: string | undefined;
  deviceKey: string | undefined;
  cachedVersionCode: number | undefined;
  installPolicy: AndroidSnapshotHelperInstallPolicy;
  inspectInstalled: boolean | undefined;
  adb: AndroidAdbExecutor;
  adbProvider: AndroidAdbProvider | AndroidAdbExecutor | undefined;
  packageName: string;
  versionCode: number;
  sha256: string;
  signal: AbortSignal | undefined;
}): Promise<Awaited<ReturnType<typeof inspectInstalledAndroidHelper>> | undefined> {
  if (
    !options.installCacheKey ||
    !options.deviceKey ||
    options.installPolicy === 'always' ||
    options.inspectInstalled ||
    options.cachedVersionCode === undefined
  ) {
    return undefined;
  }
  const liveSession = await getLiveAndroidSnapshotHelperSession(options.deviceKey);
  if (
    liveSession?.helper.packageName === options.packageName &&
    liveSession.helper.helperVersionCode === options.versionCode &&
    liveSession.helper.sha256 === options.sha256
  ) {
    return {
      reason: 'current',
      installedVersionCode: options.cachedVersionCode,
      installedSha256: options.sha256,
    };
  }
  return await inspectInstalledAndroidHelper({
    adb: options.adb,
    adbProvider: normalizeAdbProvider(options.adbProvider, options.adb),
    packageName: options.packageName,
    versionCode: options.versionCode,
    sha256: options.sha256,
    signal: options.signal,
  });
}

export async function ensureAndroidSnapshotHelper(options: {
  adb: AndroidAdbExecutor;
  adbProvider?: AndroidAdbProvider | AndroidAdbExecutor;
  artifact: AndroidSnapshotHelperArtifact;
  deviceKey?: string;
  installPolicy?: AndroidSnapshotHelperInstallPolicy;
  /** Inspect the device even when the install memo says current; the memo stays for other callers. */
  inspectInstalled?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<AndroidSnapshotHelperInstallResult> {
  const { adb, artifact } = options;
  const installPolicy = options.installPolicy ?? 'missing-or-outdated';
  const packageName = artifact.manifest.packageName;
  const versionCode = artifact.manifest.versionCode;
  const sha256 = artifact.manifest.sha256;
  if (installPolicy === 'never') {
    return {
      packageName,
      versionCode,
      installed: false,
      reason: 'skipped',
    };
  }
  const installCacheKey = getInstallCacheKey(options.deviceKey, packageName, versionCode, sha256);
  const cachedVersionCode = installCacheKey
    ? installedSnapshotHelpers.get(installCacheKey)
    : undefined;
  const cachedInstalledState = await inspectCachedSnapshotHelper({
    installCacheKey,
    deviceKey: options.deviceKey,
    cachedVersionCode,
    installPolicy,
    inspectInstalled: options.inspectInstalled,
    adb,
    adbProvider: options.adbProvider,
    packageName,
    versionCode,
    sha256,
    signal: options.signal,
  });
  if (cachedInstalledState?.reason === 'current') {
    return {
      packageName,
      versionCode,
      installedVersionCode: cachedInstalledState.installedVersionCode,
      installedSha256: cachedInstalledState.installedSha256,
      installed: false,
      reason: 'current',
    };
  }
  if (cachedInstalledState) forgetInstalledSnapshotHelper(installCacheKey);
  await verifyAndroidHelperApkChecksum(artifact.apkPath, sha256, 'Android snapshot helper');
  const installedState =
    installPolicy === 'always'
      ? {
          installedVersionCode: await readInstalledVersionCode(
            adb,
            packageName,
            options.timeoutMs,
            options.signal,
          ),
          reason: 'forced' as const,
          installedSha256: undefined,
        }
      : (cachedInstalledState ??
        (await inspectInstalledAndroidHelper({
          adb,
          adbProvider: normalizeAdbProvider(options.adbProvider, adb),
          packageName,
          versionCode,
          sha256,
          signal: options.signal,
        })));
  const { installedVersionCode, installedSha256, reason } = installedState;

  if (reason === 'current') {
    rememberInstalledSnapshotHelper(installCacheKey, installedVersionCode);
    return {
      packageName,
      versionCode,
      installedVersionCode,
      installedSha256,
      installed: false,
      reason,
    };
  }
  if (
    installPolicy !== 'always' &&
    installedVersionCode !== undefined &&
    installedVersionCode > versionCode
  ) {
    throw new AppError(
      'COMMAND_FAILED',
      'Installed Android helper is newer than the trusted artifact.',
      {
        reason: ANDROID_HELPER_ADMISSION_REASONS.newerUntrusted.reason,
        packageName,
        installedVersionCode,
        versionCode,
      },
    );
  }
  if (installPolicy === 'current-only') {
    throw new AppError(
      'COMMAND_FAILED',
      'Android snapshot helper is not installed at the current version',
      {
        reason: SNAPSHOT_HELPER_INSTALL_REASONS.notCurrent.reason,
        packageName,
        versionCode,
        installedVersionCode,
      },
    );
  }

  let result: Awaited<ReturnType<AndroidAdbExecutor>>;
  try {
    result = await installAndroidSnapshotHelper(adb, options.adbProvider ?? adb, artifact.apkPath, {
      packageName,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    forgetInstalledSnapshotHelper(installCacheKey);
    throw markAndroidSnapshotHelperInstallFailure(error, { packageName, versionCode });
  }
  if (result.exitCode !== 0) {
    forgetInstalledSnapshotHelper(installCacheKey);
    throw markAndroidSnapshotHelperInstallFailure(
      androidAdbResultError('Failed to install Android snapshot helper', result, {
        packageName,
        versionCode,
      }),
    );
  }

  rememberInstalledSnapshotHelper(installCacheKey, versionCode);
  return {
    packageName,
    versionCode,
    installedVersionCode,
    installedSha256,
    installed: true,
    reason,
  };
}

// Tags every failure of the helper install phase — nonzero results and provider
// rejections alike — so the capture layer can distinguish a device-side install
// rejection (adb/OEM policy) from a missing build artifact. Mutates details in
// place, preserving the original code, message, hint, and cause.
function markAndroidSnapshotHelperInstallFailure(
  error: unknown,
  context?: { packageName: string; versionCode: number },
): AppError {
  const appError = asAppError(error, 'COMMAND_FAILED');
  appError.details = {
    ...context,
    ...appError.details,
    androidSnapshotHelperInstallFailure: true,
  };
  return appError;
}

function normalizeAdbProvider(
  provider: AndroidAdbProvider | AndroidAdbExecutor | undefined,
  adb: AndroidAdbExecutor,
): AndroidAdbProvider {
  if (!provider) return { exec: adb };
  return typeof provider === 'function' ? { exec: provider } : provider;
}

async function readInstalledVersionCode(
  adb: AndroidAdbExecutor,
  packageName: string,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<number | undefined> {
  const result = await runAdbShell(
    adb,
    ['cmd', 'package', 'list', 'packages', '--show-versioncode', packageName],
    {
      allowFailure: true,
      timeoutMs,
      signal,
    },
  );
  if (result.exitCode === 0) {
    return parsePackageListVersionCode(`${result.stdout}\n${result.stderr}`, packageName);
  }
  return undefined;
}

async function installAndroidSnapshotHelper(
  adb: AndroidAdbExecutor,
  adbProvider: AndroidAdbProvider | AndroidAdbExecutor,
  apkPath: string,
  options: { packageName: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<Awaited<ReturnType<AndroidAdbExecutor>>> {
  const install = async () =>
    await installAndroidHelperPackage(apkPath, {
      allowFailure: true,
      provider: adbProvider,
      replace: true,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });

  const result = await install();
  if (result.exitCode === 0 || !isInstallUpdateIncompatible(result)) {
    return result;
  }

  const uninstall = await adb(['uninstall', options.packageName], {
    allowFailure: true,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  const retry = await install();
  if (retry.exitCode === 0) {
    return retry;
  }

  return {
    ...retry,
    stderr: [
      retry.stderr,
      uninstall.stderr
        ? `Previous uninstall stderr after INSTALL_FAILED_UPDATE_INCOMPATIBLE: ${uninstall.stderr}`
        : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

function parsePackageListVersionCode(output: string, packageName: string): number | undefined {
  const packagePrefix = `package:${packageName}`;
  for (const line of output.split(/\r?\n/)) {
    if (
      !line.startsWith(packagePrefix) ||
      (line.length > packagePrefix.length && !/\s/.test(line[packagePrefix.length] ?? ''))
    ) {
      continue;
    }
    const match = /(?:^|\s)versionCode:(\d+)(?:\s|$)/.exec(line);
    if (match) {
      return Number(match[1]);
    }
  }
  return undefined;
}

function isInstallUpdateIncompatible(result: { stdout: string; stderr: string }): boolean {
  return `${result.stdout}\n${result.stderr}`.includes('INSTALL_FAILED_UPDATE_INCOMPATIBLE');
}
