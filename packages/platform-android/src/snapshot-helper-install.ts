import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';
import {
  inspectInstalledAndroidHelper,
  installAndroidHelperReplacingInstalled,
  readAndroidHelperBaseApkPath,
  readInstalledAndroidHelperVersionCode,
  verifyAndroidHelperApkChecksum,
} from './helper-package-install.ts';
import { ANDROID_HELPER_INSTALL_STATE_REASONS } from './helper-artifacts.ts';
import { isAndroidSnapshotHelperSessionRunningBuild } from './snapshot-helper-session-lifecycle.ts';
import {
  androidAdbResultError,
  type AndroidAdbExecutor,
  type AndroidAdbProvider,
} from './adb-executor.ts';
import type {
  AndroidSnapshotHelperArtifact,
  AndroidSnapshotHelperInstallPolicy,
  AndroidSnapshotHelperInstallResult,
} from './snapshot-helper-types.ts';

/** The device base APK path whose bytes matched the artifact, by device, package, and artifact. */
const verifiedSnapshotHelperApkPaths = new Map<string, string>();

export function forgetAndroidSnapshotHelperInstall(options: {
  deviceKey: string;
  packageName: string;
  versionCode: number;
}): void {
  const prefix = `${options.deviceKey}\0${options.packageName}\0${options.versionCode}\0`;
  for (const cacheKey of verifiedSnapshotHelperApkPaths.keys()) {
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
  verifiedSnapshotHelperApkPaths.clear();
}

function getInstallCacheKey(
  deviceKey: string | undefined,
  packageName: string,
  versionCode: number,
  sha256: string,
): string | undefined {
  return deviceKey ? `${deviceKey}\0${packageName}\0${versionCode}\0${sha256}` : undefined;
}

function forgetInstalledSnapshotHelper(cacheKey: string | undefined): void {
  if (cacheKey) {
    verifiedSnapshotHelperApkPaths.delete(cacheKey);
  }
}

/**
 * Whether the install this process verified for the device still holds, without inspecting the APK
 * again. A live session that runs this build proves it, because replacing or removing the APK ends
 * the session's process. Otherwise an unchanged base APK path proves it.
 */
async function isVerifiedInstallCurrent(
  options: {
    adb: AndroidAdbExecutor;
    artifact: AndroidSnapshotHelperArtifact;
    deviceKey?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
  installCacheKey: string | undefined,
): Promise<boolean> {
  const verifiedApkPath = installCacheKey
    ? verifiedSnapshotHelperApkPaths.get(installCacheKey)
    : undefined;
  if (options.deviceKey === undefined || verifiedApkPath === undefined) return false;
  options.signal?.throwIfAborted();
  const { packageName, versionCode, sha256 } = options.artifact.manifest;
  if (
    isAndroidSnapshotHelperSessionRunningBuild(options.deviceKey, {
      packageName,
      versionCode,
      sha256,
    })
  )
    return true;
  const installedApkPath = await readAndroidHelperBaseApkPath(
    options.adb,
    packageName,
    options.signal,
    options.timeoutMs,
  );
  return installedApkPath === verifiedApkPath;
}

export async function ensureAndroidSnapshotHelper(options: {
  adb: AndroidAdbExecutor;
  adbProvider?: AndroidAdbProvider | AndroidAdbExecutor;
  artifact: AndroidSnapshotHelperArtifact;
  deviceKey?: string;
  installPolicy?: AndroidSnapshotHelperInstallPolicy;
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
  if (installPolicy !== 'always' && (await isVerifiedInstallCurrent(options, installCacheKey))) {
    return {
      packageName,
      versionCode,
      installedVersionCode: versionCode,
      installedSha256: sha256,
      installed: false,
      reason: 'current',
    };
  }
  forgetInstalledSnapshotHelper(installCacheKey);
  await verifyAndroidHelperApkChecksum(artifact.apkPath, sha256, 'Android snapshot helper');
  const installedState =
    installPolicy === 'always'
      ? {
          installedVersionCode: await readInstalledAndroidHelperVersionCode(
            adb,
            packageName,
            options.signal,
            options.timeoutMs,
          ),
          reason: 'forced' as const,
          installedSha256: undefined,
        }
      : await inspectInstalledAndroidHelper({
          adb,
          adbProvider: normalizeAdbProvider(options.adbProvider, adb),
          packageName,
          versionCode,
          sha256,
          signal: options.signal,
        });
  const { installedVersionCode, installedSha256, reason } = installedState;

  if (installedState.reason === 'current') {
    if (installCacheKey)
      verifiedSnapshotHelperApkPaths.set(installCacheKey, installedState.apkPath);
    return {
      packageName,
      versionCode,
      installedVersionCode,
      installedSha256,
      installed: false,
      reason,
    };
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
    result = await installAndroidHelperReplacingInstalled(adb, artifact.apkPath, packageName, {
      provider: options.adbProvider ?? adb,
      uninstallFirst:
        reason === ANDROID_HELPER_INSTALL_STATE_REASONS.newer.reason ||
        (installedVersionCode !== undefined && installedVersionCode > versionCode),
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    throw markAndroidSnapshotHelperInstallFailure(error, { packageName, versionCode });
  }
  if (result.exitCode !== 0) {
    throw markAndroidSnapshotHelperInstallFailure(
      androidAdbResultError('Failed to install Android snapshot helper', result, {
        packageName,
        versionCode,
      }),
    );
  }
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
