import type { DeviceInfo } from '@agent-device/kernel/device';
import type { AndroidAdbExecutor, AndroidAdbProvider } from './adb-executor.ts';
import { resolveAndroidHelperArtifact } from './helper-package-install.ts';
import { parseAndroidSnapshotHelperManifest } from './snapshot-helper-artifact.ts';
import {
  createAndroidHelperInstallStep,
  type AndroidSnapshotHelperInstallCheck,
} from './snapshot-helper-install.ts';
import { bindAndroidHelperRoute } from './snapshot-helper-retirement.ts';
import type {
  AndroidSnapshotHelperArtifact,
  AndroidSnapshotHelperInstallResult,
} from './snapshot-helper-types.ts';
const HELPER_INSTALL_TIMEOUT_MS = 30_000;
export type PreparedAndroidAutomationHelper = {
  adb: AndroidAdbExecutor;
  adbProvider: AndroidAdbProvider;
  artifact: AndroidSnapshotHelperArtifact;
  install: AndroidSnapshotHelperInstallResult;
  /** The command's install check, already run once; every launch of this command awaits it. */
  installCheck: AndroidSnapshotHelperInstallCheck;
  deviceKey: string;
};

// Sessions are keyed by device, so reuse must also prove the live session runs the helper binary
// this command selected; a mismatch stops the session and the command falls back to one-shot.
export function androidAutomationHelperIdentity(artifact: AndroidSnapshotHelperArtifact): {
  packageName: string;
  runner: string;
  helperVersion: string;
  helperVersionCode: number;
  sha256: string;
} {
  return {
    packageName: artifact.manifest.packageName,
    runner: artifact.manifest.instrumentationRunner,
    helperVersion: artifact.manifest.version,
    helperVersionCode: artifact.manifest.versionCode,
    sha256: artifact.manifest.sha256,
  };
}

export async function prepareAndroidAutomationHelper(
  device: DeviceInfo,
  signal?: AbortSignal,
  use: 'live-session' | 'package' = 'package',
): Promise<PreparedAndroidAutomationHelper> {
  const plan = await planAndroidAutomationHelper(bindAndroidHelperRoute(device, signal), signal);
  const install =
    use === 'live-session'
      ? await plan.installCheck.prepareForSession()
      : await plan.installCheck.prepare();
  signal?.throwIfAborted();
  return { ...plan, install };
}

export async function planAndroidAutomationHelper(
  { adbProvider, deviceKey }: ReturnType<typeof bindAndroidHelperRoute>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  // Same artifact precedence as snapshot capture: a provider-supplied helper artifact overrides
  // the bundled one so both transports install and run the single shared helper (issue #1275).
  const artifact =
    adbProvider.snapshotHelperArtifact ?? (await resolveAndroidAutomationHelperArtifact());
  const installCheck = createAndroidHelperInstallStep({
    adb: adbProvider.exec,
    adbProvider,
    artifact,
    deviceKey,
    installPolicy: 'missing-or-outdated',
    command: 'touch',
    timeoutMs: HELPER_INSTALL_TIMEOUT_MS,
    signal,
  });
  return { adb: adbProvider.exec, adbProvider, artifact, installCheck, deviceKey };
}

async function resolveAndroidAutomationHelperArtifact(): Promise<AndroidSnapshotHelperArtifact> {
  return await resolveAndroidHelperArtifact({
    helperDirName: 'snapshot-helper',
    manifestFileName: (version) => `agent-device-android-snapshot-helper-${version}.manifest.json`,
    parseManifest: (value) => {
      const manifest = parseAndroidSnapshotHelperManifest(value);
      return {
        ...manifest,
        assetName:
          manifest.assetName ?? `agent-device-android-snapshot-helper-${manifest.version}.apk`,
      };
    },
    unavailableMessage:
      'Android automation requires the bundled Android automation helper artifact, but it was not found or could not be read',
  });
}
