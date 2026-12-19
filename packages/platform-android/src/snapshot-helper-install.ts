import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';
import { emitDiagnostic, withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import {
  bindAndroidHelperAdmission,
  isAndroidHelperBorrowed,
  prepareAndroidHelperInstall,
} from './snapshot-helper-session-lifecycle.ts';
import { isAndroidHelperStateShared } from './snapshot-helper-retirement.ts';
import {
  inspectInstalledAndroidHelper,
  installAndroidHelperReplacingInstalled,
  readAndroidHelperBaseApkPath,
  verifyAndroidHelperApkChecksum,
} from './helper-package-install.ts';
import { ANDROID_HELPER_INSTALL_STATE_REASONS } from './helper-artifacts.ts';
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

/** A verified build's APK path, or null after install until the next command verifies its path. */
const verifiedSnapshotHelperApkPaths = new Map<string, string | null>();

export function forgetAndroidSnapshotHelperInstall(options: {
  deviceKey: string;
  packageName: string;
  versionCode?: number;
}): void {
  const version = options.versionCode === undefined ? '' : `${options.versionCode}\0`;
  const prefix = `${options.deviceKey}\0${options.packageName}\0${version}`;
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
  // Only a route's own verification admits a warm launch on it. Operation-local keys verify every
  // launch, because nothing they learn is published.
  return deviceKey && isAndroidHelperStateShared(deviceKey)
    ? `${deviceKey}\0${packageName}\0${versionCode}\0${sha256}`
    : undefined;
}

function forgetInstalledSnapshotHelper(cacheKey: string | undefined): void {
  if (cacheKey) {
    verifiedSnapshotHelperApkPaths.delete(cacheKey);
  }
}

type AndroidSnapshotHelperInstallOptions = {
  adb: AndroidAdbExecutor;
  adbProvider?: AndroidAdbProvider | AndroidAdbExecutor;
  artifact: AndroidSnapshotHelperArtifact;
  deviceKey?: string;
  installPolicy?: AndroidSnapshotHelperInstallPolicy;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/**
 * The helper install check of one command. Every launch of helper instrumentation awaits it, so
 * nothing starts a helper whose install this command did not check. The first `ensure` runs the
 * check and later ones reuse its result; a failed launch calls `forget`, so the next launch checks
 * again. Create one per command and never keep it beyond that command.
 */
export type AndroidSnapshotHelperInstallCheck = Readonly<{
  ensure(): Promise<AndroidSnapshotHelperInstallResult>;
  failed(): boolean;
  forget(): void;
}>;

/** `check` runs `ensureAndroidSnapshotHelper` for the command, with whatever reporting the caller adds. */
export function createAndroidSnapshotHelperInstallCheck(
  check: () => Promise<AndroidSnapshotHelperInstallResult>,
  cacheKey?: string,
): AndroidSnapshotHelperInstallCheck {
  let checked: Promise<AndroidSnapshotHelperInstallResult> | 'failed' | undefined;
  return {
    ensure: () => {
      // Another build may have replaced this one between preparation and the launch turn.
      if (
        checked &&
        checked !== 'failed' &&
        (!cacheKey || verifiedSnapshotHelperApkPaths.has(cacheKey))
      ) {
        return checked.then(currentAfterInstall);
      }
      const run = (checked = check());
      return run.catch((error: unknown) => {
        if (checked === run) checked = 'failed';
        throw error;
      });
    },
    failed: () => checked === 'failed',
    forget: () => {
      checked = undefined;
    },
  };
}

function currentAfterInstall(
  result: AndroidSnapshotHelperInstallResult,
): AndroidSnapshotHelperInstallResult {
  if (!result.installed) return result;
  return {
    packageName: result.packageName,
    versionCode: result.versionCode,
    installedVersionCode: result.versionCode,
    installed: false,
    reason: 'current',
  };
}

/**
 * A command's whole install step. Each run is timed and reports its decision, and a run that
 * installed the helper stops the device's helper session, whose process the install already ended,
 * so no caller acts on `installed`. `command` names the diagnostic phases the step reports under.
 */
export function createAndroidHelperInstallStep(
  options: AndroidSnapshotHelperInstallOptions & {
    deviceKey: string;
    installPolicy: AndroidSnapshotHelperInstallPolicy;
    command: 'snapshot' | 'touch';
  },
) {
  const { artifact, command, deviceKey, signal } = options;
  const { packageName, versionCode, sha256 } = artifact.manifest;
  const cacheKey = getInstallCacheKey(deviceKey, packageName, versionCode, sha256);
  const check = createAndroidSnapshotHelperInstallCheck(async () => {
    const installPolicy = isAndroidHelperBorrowed() ? 'current-only' : options.installPolicy;
    const install = await withDiagnosticTimer(
      `android_${command}_helper_install`,
      async () => await ensureAndroidSnapshotHelper({ ...options, installPolicy }),
      {
        packageName: artifact.manifest.packageName,
        versionCode: artifact.manifest.versionCode,
        installPolicy,
      },
    );
    emitDiagnostic({
      phase: `android_${command}_helper_install_decision`,
      data: {
        packageName: install.packageName,
        versionCode: install.versionCode,
        installedVersionCode: install.installedVersionCode,
        artifactSha256: artifact.manifest.sha256,
        installedSha256: install.installedSha256,
        installed: install.installed,
        reason: install.reason,
      },
    });
    return install;
  }, cacheKey);
  return { ...check, prepare: () => prepareAndroidHelperInstall(deviceKey, check, signal) };
}

export async function ensureAndroidSnapshotHelper(
  options: AndroidSnapshotHelperInstallOptions,
): Promise<AndroidSnapshotHelperInstallResult> {
  const { adb, artifact, deviceKey } = options;
  const checkAdmission = deviceKey ? bindAndroidHelperAdmission(deviceKey) : undefined;
  const installPolicy = options.installPolicy ?? 'missing-or-outdated';
  const packageName = artifact.manifest.packageName;
  const versionCode = artifact.manifest.versionCode;
  const sha256 = artifact.manifest.sha256;
  const installCacheKey = getInstallCacheKey(options.deviceKey, packageName, versionCode, sha256);
  const verifiedApkPath = installCacheKey
    ? verifiedSnapshotHelperApkPaths.get(installCacheKey)
    : undefined;
  if (
    typeof verifiedApkPath === 'string' &&
    (await readAndroidHelperBaseApkPath(adb, packageName, options.signal, options.timeoutMs)) ===
      verifiedApkPath
  ) {
    return {
      packageName,
      versionCode,
      installedVersionCode: versionCode,
      installedSha256: sha256,
      installed: false,
      reason: 'current',
    };
  }
  checkAdmission?.();
  forgetInstalledSnapshotHelper(installCacheKey);
  await verifyAndroidHelperApkChecksum(artifact.apkPath, sha256, 'Android snapshot helper');
  const installedState = await inspectInstalledAndroidHelper({
    adb,
    adbProvider: normalizeAdbProvider(options.adbProvider, adb),
    packageName,
    versionCode,
    sha256,
    signal: options.signal,
  });
  const { installedVersionCode, installedSha256, reason } = installedState;

  checkAdmission?.();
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

  if (deviceKey) forgetAndroidSnapshotHelperInstall({ deviceKey, packageName });
  let result: Awaited<ReturnType<AndroidAdbExecutor>>;
  try {
    result = await installAndroidHelperReplacingInstalled(adb, artifact.apkPath, packageName, {
      provider: options.adbProvider ?? adb,
      checkAdmission,
      uninstallFirst:
        reason === ANDROID_HELPER_INSTALL_STATE_REASONS.newer.reason ||
        (installedVersionCode !== undefined && installedVersionCode > versionCode),
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    checkAdmission?.();
    throw markAndroidSnapshotHelperInstallFailure(error, { packageName, versionCode });
  }
  checkAdmission?.();
  if (result.exitCode !== 0) {
    throw markAndroidSnapshotHelperInstallFailure(
      androidAdbResultError('Failed to install Android snapshot helper', result, {
        packageName,
        versionCode,
      }),
    );
  }
  if (installCacheKey) verifiedSnapshotHelperApkPaths.set(installCacheKey, null);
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
