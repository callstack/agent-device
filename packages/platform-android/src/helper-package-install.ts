import path from 'node:path';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import { findProjectRoot, readVersion } from '@agent-device/host-kit/version';
import {
  admittedAdbCommand,
  androidAdbResultError,
  installAndroidAdbPackage,
  pullAndroidAdbFile,
  runAdbShell,
  type AndroidAdbExecutor,
  type AndroidAdbExecutorResult,
  type AndroidAdbProvider,
} from './adb-executor.ts';
import type { AndroidAdbPackageInstallOptions } from './adb-transfer.ts';
import {
  attachAndroidHelperInstallTimeoutHint,
  hasAndroidAdbInstallSignatureMismatch,
} from './adb-failure.ts';
import { requireAndroidAdbHost } from './adb-host.ts';
import {
  ANDROID_HELPER_INSTALL_STATE_REASONS,
  type AndroidHelperInstallDecision,
  type InstalledAndroidHelperState,
} from './helper-artifacts.ts';

// Shared install/version-check/checksum lifecycle for the three Android helper APKs.

export type { AndroidHelperInstallDecision, InstalledAndroidHelperState };

const ANDROID_HELPER_IDENTITY_TIMEOUT_MS = 10_000;

/**
 * The one install seam every Android helper APK crosses, so an install timeout carries the
 * install-specific hint wherever a helper is pushed on. Non-timeout failures pass through
 * exactly as the transfer layer classified them; app installs keep their own advice.
 */
async function installAndroidHelperPackage(
  apkPath: string,
  options?: AndroidAdbPackageInstallOptions,
): Promise<AndroidAdbExecutorResult> {
  try {
    return await installAndroidAdbPackage(apkPath, options);
  } catch (error) {
    throw attachAndroidHelperInstallTimeoutHint(error);
  }
}

/**
 * Installs a helper over the installed one. A helper signed with another key cannot be updated
 * in place, so it is removed and the install runs once more.
 */
export async function installAndroidHelperReplacingInstalled(
  adb: AndroidAdbExecutor,
  apkPath: string,
  packageName: string,
  options: AndroidAdbPackageInstallOptions & {
    uninstallFirst?: boolean;
    checkAdmission?: () => void;
    beforeUninstall?: () => Promise<void>;
  },
): Promise<AndroidAdbExecutorResult> {
  const { uninstallFirst, checkAdmission, beforeUninstall, ...installOptions } = options;
  const uninstall = admittedAdbCommand(checkAdmission, async () => {
    if (beforeUninstall) {
      await beforeUninstall();
      checkAdmission?.();
    }
    return await adb(['uninstall', packageName], {
      allowFailure: true,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  });
  if (uninstallFirst) await uninstall();
  const install = admittedAdbCommand(checkAdmission, () =>
    installAndroidHelperPackage(apkPath, { ...installOptions, replace: true, allowFailure: true }),
  );
  const result = await install();
  if (result.exitCode === 0 || !hasAndroidAdbInstallSignatureMismatch(result)) {
    return result;
  }
  const uninstalled = await uninstall();
  const retry = await install();
  if (retry.exitCode === 0 || uninstalled.exitCode === 0) return retry;
  const uninstallOutput = [uninstalled.stdout, uninstalled.stderr].filter(Boolean).join('\n');
  if (!uninstallOutput) return retry;
  return {
    ...retry,
    stderr: [
      retry.stderr,
      `Previous uninstall output after INSTALL_FAILED_UPDATE_INCOMPATIBLE: ${uninstallOutput}`,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

async function ensureAndroidHelperPackageInstalled(options: {
  adb: AndroidAdbExecutor;
  adbProvider: AndroidAdbProvider;
  packageName: string;
  versionCode: number;
  apkPath: string;
  sha256: string;
  cache: Map<string, string>;
  deviceKey: string;
  beforeInstall?: () => Promise<void>;
  beforeUninstall?: () => Promise<void>;
  installTimeoutMs: number;
  helperLabel: string;
}): Promise<AndroidHelperInstallDecision> {
  const {
    adb,
    adbProvider,
    packageName,
    versionCode,
    apkPath,
    sha256,
    cache,
    deviceKey,
    installTimeoutMs,
    helperLabel,
  } = options;
  const cacheKey = `${deviceKey}\0${packageName}\0${versionCode}\0${sha256}`;
  const verifiedApkPath = cache.get(cacheKey);
  // The memo skips the checksums, never the path check: a wiped, restored, or reinstalled helper
  // no longer lives at the verified path.
  if (
    verifiedApkPath !== undefined &&
    (await readAndroidHelperBaseApkPath(adb, packageName)) === verifiedApkPath
  ) {
    return {
      packageName,
      versionCode,
      installedSha256: sha256,
      installed: false,
      reason: 'current',
    };
  }
  cache.delete(cacheKey);
  await verifyAndroidHelperApkChecksum(apkPath, sha256, helperLabel);
  const state = await inspectInstalledAndroidHelper({
    adb,
    adbProvider,
    packageName,
    versionCode,
    sha256,
  });

  if (state.reason === 'current') {
    cache.set(cacheKey, state.apkPath);
    return {
      packageName,
      versionCode,
      installedVersionCode: state.installedVersionCode,
      installedSha256: state.installedSha256,
      installed: false,
      reason: state.reason,
    };
  }

  await options.beforeInstall?.();
  const result = await installAndroidHelperReplacingInstalled(adb, apkPath, packageName, {
    uninstallFirst: state.reason === ANDROID_HELPER_INSTALL_STATE_REASONS.newer.reason,
    provider: adbProvider,
    timeoutMs: installTimeoutMs,
    beforeUninstall: options.beforeUninstall,
  });
  if (result.exitCode !== 0) {
    throw androidAdbResultError(`Failed to install ${helperLabel}`, result, {
      packageName,
      versionCode,
      reason: state.reason,
    });
  }
  return {
    packageName,
    versionCode,
    ...state,
    installed: true,
  };
}

/**
 * The installed helper's base APK path. Android 8.0 and later give each install a new random
 * directory, so an unchanged path after a verified install names the same APK bytes.
 */
export async function readAndroidHelperBaseApkPath(
  adb: AndroidAdbExecutor,
  packageName: string,
  signal?: AbortSignal,
  timeoutMs = ANDROID_HELPER_IDENTITY_TIMEOUT_MS,
): Promise<string | undefined> {
  const result = await runAdbShell(adb, ['pm', 'path', packageName], {
    allowFailure: true,
    timeoutMs,
    signal,
  });
  return result.exitCode === 0 ? readBaseApkPath(result.stdout) : undefined;
}

export async function inspectInstalledAndroidHelper(options: {
  adb: AndroidAdbExecutor;
  adbProvider: AndroidAdbProvider;
  packageName: string;
  versionCode: number;
  sha256: string;
  signal?: AbortSignal;
}): Promise<InstalledAndroidHelperState> {
  const { adb, adbProvider, packageName, versionCode, sha256, signal } = options;
  const installedVersionCode = await readInstalledAndroidHelperVersionCode(
    adb,
    packageName,
    signal,
  );
  if (installedVersionCode === undefined)
    return { reason: ANDROID_HELPER_INSTALL_STATE_REASONS.missing.reason };
  if (installedVersionCode < versionCode)
    return {
      installedVersionCode,
      reason: ANDROID_HELPER_INSTALL_STATE_REASONS.outdated.reason,
    };
  if (installedVersionCode > versionCode)
    return { installedVersionCode, reason: ANDROID_HELPER_INSTALL_STATE_REASONS.newer.reason };

  try {
    const { apkPath, installedSha256 } = await readInstalledAndroidPackageApk(
      adb,
      adbProvider,
      packageName,
      signal,
    );
    return installedSha256 === sha256
      ? { installedVersionCode, installedSha256, apkPath, reason: 'current' }
      : {
          installedVersionCode,
          installedSha256,
          reason: ANDROID_HELPER_INSTALL_STATE_REASONS.mismatched.reason,
        };
  } catch {
    signal?.throwIfAborted();
    return {
      installedVersionCode,
      reason: ANDROID_HELPER_INSTALL_STATE_REASONS.unverifiable.reason,
    };
  }
}

// Resolves an npm-bundled helper artifact: parses/validates its manifest, confirms the APK exists.
export async function resolveAndroidHelperArtifact<
  Manifest extends { assetName: string },
>(options: {
  helperDirName: string;
  manifestFileName: (version: string) => string;
  parseManifest: (value: unknown) => Manifest;
  unavailableMessage: string;
}): Promise<{ apkPath: string; manifest: Manifest }> {
  const files = requireAndroidAdbHost().files;
  const version = readVersion();
  const helperDir = path.join(findProjectRoot(), 'android', options.helperDirName, 'dist');
  const manifestPath = path.join(helperDir, options.manifestFileName(version));
  try {
    const manifest = options.parseManifest(JSON.parse(await files.readText(manifestPath)));
    const apkPath = path.join(helperDir, manifest.assetName);
    await files.access(apkPath);
    return { apkPath, manifest };
  } catch (error) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      options.unavailableMessage,
      { manifestPath, error: normalizeError(error).message },
      error,
    );
  }
}

// Binds cache/timeout/label once per helper to a one-line ensureAndroidXxxHelper.
export function makeEnsureAndroidHelperInstalled<
  Artifact extends {
    apkPath: string;
    manifest: { packageName: string; versionCode: number; sha256: string };
  },
>(params: {
  cache: Map<string, string>;
  installTimeoutMs: number;
  helperLabel: string;
}): (options: {
  adb: AndroidAdbExecutor;
  adbProvider: AndroidAdbProvider;
  artifact: Artifact;
  deviceKey: string;
  beforeInstall?: () => Promise<void>;
  beforeUninstall?: () => Promise<void>;
}) => Promise<AndroidHelperInstallDecision> {
  return async (options) => {
    return await ensureAndroidHelperPackageInstalled({
      adb: options.adb,
      adbProvider: options.adbProvider,
      packageName: options.artifact.manifest.packageName,
      versionCode: options.artifact.manifest.versionCode,
      apkPath: options.artifact.apkPath,
      sha256: options.artifact.manifest.sha256,
      cache: params.cache,
      deviceKey: options.deviceKey,
      beforeInstall: options.beforeInstall,
      beforeUninstall: options.beforeUninstall,
      installTimeoutMs: params.installTimeoutMs,
      helperLabel: params.helperLabel,
    });
  };
}

/**
 * The installed versionCode from `dumpsys package`, which every supported Android level answers.
 * `pm list packages --show-versioncode` is absent before Android 8.0.
 */
async function readInstalledAndroidHelperVersionCode(
  adb: AndroidAdbExecutor,
  packageName: string,
  signal?: AbortSignal,
): Promise<number | undefined> {
  const result = await runAdbShell(adb, ['dumpsys', 'package', packageName], {
    allowFailure: true,
    timeoutMs: 5_000,
    signal,
  });
  if (result.exitCode !== 0) return undefined;
  const match = new RegExp(
    `Package \\[${escapeRegExp(packageName)}\\][\\s\\S]*?\\bversionCode=(\\d+)`,
  ).exec(result.stdout);
  return match ? Number(match[1]) : undefined;
}

async function readInstalledAndroidPackageApk(
  adb: AndroidAdbExecutor,
  adbProvider: AndroidAdbProvider,
  packageName: string,
  signal?: AbortSignal,
): Promise<{ apkPath: string; installedSha256: string }> {
  const remotePath = await readAndroidHelperBaseApkPath(adb, packageName, signal);
  if (!remotePath) {
    throw new AppError('COMMAND_FAILED', 'Could not resolve installed Android helper APK');
  }
  return {
    apkPath: remotePath,
    installedSha256: await readAndroidDeviceFileSha256(adbProvider, remotePath, signal),
  };
}

/** The SHA-256 of one file on the device, pulled to a private temp directory and hashed there. */
export async function readAndroidDeviceFileSha256(
  adbProvider: AndroidAdbProvider,
  remotePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const files = requireAndroidAdbHost().files;
  const tempDirectory = await files.makeTempDirectory('agent-device-helper-');
  const localPath = path.join(tempDirectory, 'base.apk');
  try {
    const pull = await pullAndroidAdbFile(remotePath, localPath, {
      provider: adbProvider,
      allowFailure: true,
      timeoutMs: ANDROID_HELPER_IDENTITY_TIMEOUT_MS,
      signal,
    });
    if (pull.exitCode !== 0) {
      throw androidAdbResultError('Could not read installed Android helper APK', pull, {
        remotePath,
      });
    }
    return await sha256File(localPath);
  } finally {
    await files.remove(tempDirectory, { recursive: true, force: true });
  }
}

/** The base APK path among the `package:` lines `pm path` prints. */
export function readBaseApkPath(output: string): string | undefined {
  return output
    .split(/\r?\n/)
    .map((line) => (line.startsWith('package:') ? line.slice('package:'.length).trim() : ''))
    .find((candidate) => candidate.endsWith('/base.apk'));
}

export async function verifyAndroidHelperApkChecksum(
  apkPath: string,
  expectedSha256: string,
  helperLabel: string,
): Promise<void> {
  const actual = await sha256File(apkPath);
  if (actual !== expectedSha256) {
    throw new AppError('COMMAND_FAILED', `${helperLabel} APK checksum mismatch`, {
      apkPath,
      expectedSha256,
      actualSha256: actual,
    });
  }
}

async function sha256File(filePath: string): Promise<string> {
  const files = requireAndroidAdbHost().files;
  return files.sha256(await files.readBytes(filePath));
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}
