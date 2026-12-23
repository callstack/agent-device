import { AppError, asAppError, type ReasonTable } from '@agent-device/kernel/errors';
import { emitDiagnostic, withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import {
  bindAndroidHelperAdmission,
  isAndroidHelperBorrowed,
  isCurrentAndroidSnapshotHelperSession,
  operationEpoch,
  prepareAndroidHelperInstall,
  type AndroidSnapshotHelperSession,
} from './snapshot-helper-session-lifecycle.ts';
import { matchesSessionHelperIdentity } from './snapshot-helper-session-protocol.ts';
import { androidAdbExecutorSource } from './adb-provider-normalization.ts';
import { isAndroidHelperStateShared } from './snapshot-helper-retirement.ts';
import {
  inspectInstalledAndroidHelper,
  installAndroidHelperReplacingInstalled,
  readAndroidHelperBaseApkPath,
  verifyAndroidHelperApkChecksum,
} from './helper-package-install.ts';
import { ANDROID_HELPER_INSTALL_STATE_REASONS } from './helper-artifacts.ts';
import {
  admittedAdbCommand,
  androidAdbResultError,
  type AndroidAdbExecutor,
  type AndroidAdbProvider,
} from './adb-executor.ts';
import type {
  AndroidSnapshotHelperArtifact,
  AndroidSnapshotHelperInstallPolicy,
  AndroidSnapshotHelperInstallResult,
} from './snapshot-helper-types.ts';

type SnapshotHelperInstallState = { kind: 'installed' } | { kind: 'verified'; apkPath: string };
const snapshotHelperInstalls = new Map<
  string,
  SnapshotHelperInstallState & { revision: AbortSignal }
>();

export function forgetAndroidSnapshotHelperInstall(options: {
  deviceKey: string;
  packageName: string;
  versionCode?: number;
}): void {
  const version = options.versionCode === undefined ? '' : `${options.versionCode}\0`;
  const prefix = `${options.deviceKey}\0${options.packageName}\0${version}`;
  for (const cacheKey of snapshotHelperInstalls.keys()) {
    if (cacheKey.startsWith(prefix)) forgetInstalledSnapshotHelper(cacheKey);
  }
}

/** Why a snapshot capture refuses before it installs anything. */
const SNAPSHOT_HELPER_INSTALL_REASONS = {
  // The check could not establish a current build.
  notCurrent: { reason: 'android-snapshot-helper-not-current' },
} as const satisfies ReasonTable<'android snapshot helper'>;

/** The requested command could not use a verified helper build. */
export function isAndroidSnapshotHelperNotCurrentError(error: unknown): boolean {
  return asAppError(error).details?.reason === SNAPSHOT_HELPER_INSTALL_REASONS.notCurrent.reason;
}

/**
 * @internal Test isolation hook for process-global snapshot helper install cache.
 */
export function resetAndroidSnapshotHelperInstallCache(): void {
  snapshotHelperInstalls.clear();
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

function rememberInstall(
  cacheKey: string | undefined,
  state: SnapshotHelperInstallState,
  verification: InstallVerification,
) {
  const { revision } = verification;
  revision.throwIfAborted();
  if (cacheKey) snapshotHelperInstalls.set(cacheKey, { ...state, revision });
}

function forgetInstalledSnapshotHelper(cacheKey: string | undefined): void {
  if (cacheKey) {
    snapshotHelperInstalls.delete(cacheKey);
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
 * only a still-verified build on a shared route can reuse the result. A failed launch calls
 * `forget`, so the next launch checks again. Create one per command.
 */
export type AndroidSnapshotHelperInstallCheck = Readonly<{
  epoch: number;
  ensure(): Promise<AndroidSnapshotHelperInstallResult>;
  forLaunch(adb: AndroidAdbExecutor, checkAdmission?: () => void): Promise<AndroidAdbExecutor>;
  revision(): AbortSignal | undefined;
  failed(): boolean;
  forget(): void;
}>;

/** `check` runs `ensureAndroidSnapshotHelper` for the command, with whatever reporting the caller adds. */
export function createAndroidSnapshotHelperInstallCheck(
  check: () => Promise<AndroidSnapshotHelperInstallResult>,
  cacheKey?: string,
  verification?: InstallVerification,
): AndroidSnapshotHelperInstallCheck {
  let checked: Promise<AndroidSnapshotHelperInstallResult> | 'failed' | undefined;
  return {
    epoch: operationEpoch(),
    revision: () => verification?.revision,
    ensure: () => {
      // Another build may have replaced this one between preparation and the launch turn.
      if (
        checked &&
        checked !== 'failed' &&
        cacheKey &&
        verification &&
        !verification.revision.aborted &&
        verification.revision === snapshotHelperInstalls.get(cacheKey)?.revision
      ) {
        return checked.then(currentAfterInstall);
      }
      const run = (checked = check());
      return run.catch((error: unknown) => {
        if (checked === run) checked = 'failed';
        throw error;
      });
    },
    async forLaunch(adb, checkAdmission) {
      await this.ensure();
      const revision = this.revision();
      return admittedAdbCommand(() => {
        checkAdmission?.();
        revision?.throwIfAborted();
      }, adb);
    },
    failed: () => checked === 'failed' || verification?.revision.aborted === true,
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
  const verification = installVerification(options.adb);
  let firstReason: AndroidSnapshotHelperInstallResult['reason'] | undefined;
  const runCheck = async () => {
    const installPolicy = isAndroidHelperBorrowed() ? 'current-only' : options.installPolicy;
    const install = await withDiagnosticTimer(
      `android_${command}_helper_install`,
      async () => await verifyOrInstallSnapshotHelper({ ...options, installPolicy }, verification),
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
    firstReason ??= install.reason;
    return install;
  };
  const check = createAndroidSnapshotHelperInstallCheck(runCheck, cacheKey, verification);
  const prepare = async (use: 'live-session' | 'package' = 'package') => {
    const install = await prepareAndroidHelperInstall(
      deviceKey,
      async (session) =>
        (use === 'live-session' && session
          ? installProvenBySession(session, artifact)
          : undefined) ?? (await check.ensure()),
      signal,
    );
    firstReason ??= install.reason;
    return install;
  };
  return {
    ...check,
    prepare,
    // A route-less command can only launch one-shot. Verify inside that turn, once per launch.
    prepareForLaunch: () => (cacheKey ? prepare('live-session') : undefined),
    firstReason: () => firstReason,
  };
}

// Android ends the helper process when its package is replaced or removed, so a ready session of the
// selected build on this route already proves the install. The command's check stays unrun, so a
// later launch of the same command still verifies for itself.
function installProvenBySession(
  session: AndroidSnapshotHelperSession,
  { manifest }: AndroidSnapshotHelperArtifact,
): AndroidSnapshotHelperInstallResult | undefined {
  const { packageName, versionCode, sha256 } = manifest;
  const selected = {
    packageName,
    runner: manifest.instrumentationRunner,
    helperVersionCode: versionCode,
    sha256,
  };
  if (
    !isCurrentAndroidSnapshotHelperSession(session) ||
    !matchesSessionHelperIdentity(session.helper, selected)
  )
    return undefined;
  return {
    packageName,
    versionCode,
    installedVersionCode: versionCode,
    installedSha256: sha256,
    installed: false,
    reason: 'current',
  };
}

// Routes own build trust. Mutations invalidate every alias of an executor, including bare
// executors. A provider can invoke a second command during a pull, so queuing it would deadlock.
function installVerification(adb: AndroidAdbExecutor) {
  const source = androidAdbExecutorSource(adb);
  return {
    revision: source.helperRevision.signal,
    observe() {
      this.revision = source.helperRevision.signal;
      this.revision.throwIfAborted();
      return this.revision;
    },
    begin() {
      this.revision.throwIfAborted();
      source.helperRevision.abort(helperChanged());
    },
    finish() {
      source.helperRevision = new AbortController();
      this.revision = source.helperRevision.signal;
    },
  };
}

type InstallVerification = ReturnType<typeof installVerification>;

function helperChanged(build?: { packageName: string; versionCode: number }) {
  return new AppError('COMMAND_FAILED', 'Android helper changed during verification', {
    ...build,
    reason: SNAPSHOT_HELPER_INSTALL_REASONS.notCurrent.reason,
    dispatched: 'no',
  });
}

async function inspectSnapshotHelper(
  options: AndroidSnapshotHelperInstallOptions,
  verification: InstallVerification,
  checkAdmission: (() => void) | undefined,
) {
  const { adb, artifact, signal } = options;
  const { packageName, versionCode } = artifact.manifest;
  const adbProvider = normalizeAdbProvider(options.adbProvider, adb);
  for (let attempt = 0; attempt < 2; attempt++) {
    const revision = verification.observe();
    const state = await inspectInstalledAndroidHelper({
      ...artifact.manifest,
      adb,
      adbProvider,
      signal,
    });
    checkAdmission?.();
    if (!revision.aborted) return state;
  }
  throw helperChanged({ packageName, versionCode });
}

export function ensureAndroidSnapshotHelper(options: AndroidSnapshotHelperInstallOptions) {
  return verifyOrInstallSnapshotHelper(options, installVerification(options.adb));
}

async function verifyOrInstallSnapshotHelper(
  options: AndroidSnapshotHelperInstallOptions,
  verification: InstallVerification,
): Promise<AndroidSnapshotHelperInstallResult> {
  const { adb, artifact, deviceKey } = options;
  const checkAdmission = deviceKey ? bindAndroidHelperAdmission(deviceKey) : undefined;
  const installPolicy = options.installPolicy ?? 'missing-or-outdated';
  const packageName = artifact.manifest.packageName;
  const versionCode = artifact.manifest.versionCode;
  const sha256 = artifact.manifest.sha256;
  const installCacheKey = getInstallCacheKey(options.deviceKey, packageName, versionCode, sha256);
  const revision = verification.observe();
  const cached = installCacheKey ? snapshotHelperInstalls.get(installCacheKey) : undefined;
  if (
    cached?.kind === 'verified' &&
    cached.revision === revision &&
    (await readAndroidHelperBaseApkPath(adb, packageName, options.signal, options.timeoutMs)) ===
      cached.apkPath
  ) {
    checkAdmission?.();
    revision.throwIfAborted();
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
  const installedState = await inspectSnapshotHelper(options, verification, checkAdmission);
  const { installedVersionCode, installedSha256, reason } = installedState;

  checkAdmission?.();
  if (installedState.reason === 'current') {
    rememberInstall(
      installCacheKey,
      { kind: 'verified', apkPath: installedState.apkPath },
      verification,
    );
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
  verification.begin();
  try {
    result = await installAndroidHelperReplacingInstalled(adb, artifact.apkPath, packageName, {
      provider: options.adbProvider ?? adb,
      checkAdmission,
      uninstallFirst: reason === ANDROID_HELPER_INSTALL_STATE_REASONS.newer.reason,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    checkAdmission?.();
    throw markAndroidSnapshotHelperInstallFailure(error, { packageName, versionCode });
  } finally {
    verification.finish();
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
  rememberInstall(installCacheKey, { kind: 'installed' }, verification);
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
