import { fileURLToPath } from 'node:url';
import type { AndroidAdbExecutor, AndroidAdbExecutorResult } from '../../adb-executor.ts';
import { trustedInstalledSnapshotHelperResult as installedHelperResult } from '@agent-device/test-kit';
import type { AndroidSnapshotHelperArtifact } from '../../snapshot-helper-types.ts';
import {
  createAndroidSnapshotHelperInstallCheck,
  type AndroidSnapshotHelperInstallCheck,
} from '../../snapshot-helper-install.ts';

const SNAPSHOT_HELPER_PACKAGE = 'com.callstack.agentdevice.snapshothelper';
const SNAPSHOT_HELPER_FIXTURE_APK_PATH = fileURLToPath(
  new URL('./fixtures/android-helper-apk.fixture', import.meta.url),
);
const SNAPSHOT_HELPER_FIXTURE_APK_SHA256 =
  'a5f6a2fba1163bba2f13026bd3a192f52ba2816524b7cfa83c6b7ca568f6710a';

export const ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT: AndroidSnapshotHelperArtifact = {
  apkPath: SNAPSHOT_HELPER_FIXTURE_APK_PATH,
  manifest: {
    name: 'android-snapshot-helper',
    version: '0.13.3',
    apkUrl: null,
    sha256: SNAPSHOT_HELPER_FIXTURE_APK_SHA256,
    packageName: SNAPSHOT_HELPER_PACKAGE,
    versionCode: 13003,
    instrumentationRunner: `${SNAPSHOT_HELPER_PACKAGE}/.SnapshotInstrumentation`,
    helperApiVersion: 3,
    minSdk: 23,
    targetSdk: 36,
    outputFormat: 'uiautomator-xml',
    statusProtocol: 'android-snapshot-helper-v1',
  },
};

export function trustedInstalledSnapshotHelperResult(
  args: readonly string[],
  artifact: Parameters<typeof installedHelperResult>[1] = ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
): AndroidAdbExecutorResult | undefined {
  return installedHelperResult(args, artifact);
}

const artifact = ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT;
export const newerHelper = {
  ...artifact,
  manifest: { ...artifact.manifest, versionCode: artifact.manifest.versionCode + 1 },
};

/** Two builds of one helper. Each successful install switches to the other build. */
export function helperBuilds(
  before?: (
    args: readonly string[],
    installed: AndroidSnapshotHelperArtifact | undefined,
  ) => Promise<string | undefined>,
) {
  let installed: AndroidSnapshotHelperArtifact | undefined = artifact;
  const mutations: string[] = [];
  const wrapExec =
    (exec: AndroidAdbExecutor): AndroidAdbExecutor =>
    async (args, options) => {
      const action = args[0];
      const mutation = action === 'install' || action === 'uninstall';
      if (mutation) mutations.push(action);
      const stderr = await before?.(args, installed);
      if (stderr) return { exitCode: 1, stdout: '', stderr };
      if (!mutation) {
        if (!installed && (args.includes('dumpsys') || args.includes('path') || action === 'pull'))
          return { exitCode: 1, stdout: '', stderr: '' };
        return trustedInstalledSnapshotHelperResult(args, installed) ?? (await exec(args, options));
      }
      installed =
        action === 'uninstall' ? undefined : installed === artifact ? newerHelper : artifact;
      return { exitCode: 0, stdout: 'Success', stderr: '' };
    };
  return { wrapExec, mutations, installed: () => installed };
}

export function createAndroidSnapshotHelperExecutor(options: {
  readonly exec: AndroidAdbExecutor;
  readonly captureXml: () => string | Promise<string>;
}): AndroidAdbExecutor {
  return async (args, execOptions) => {
    const installedHelper = trustedInstalledSnapshotHelperResult(args);
    if (installedHelper) return installedHelper;
    if (isAndroidSnapshotHelperCapture(args)) {
      return {
        exitCode: 0,
        stdout: androidSnapshotHelperOutput(await options.captureXml()),
        stderr: '',
      };
    }
    return await options.exec(args, execOptions);
  };
}

function isAndroidSnapshotHelperCapture(args: readonly string[]): boolean {
  return args[0] === 'shell' && args[1] === 'am' && args[2] === 'instrument';
}

function androidSnapshotHelperOutput(xml: string): string {
  return [
    'INSTRUMENTATION_STATUS: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_STATUS: helperApiVersion=1',
    'INSTRUMENTATION_STATUS: outputFormat=uiautomator-xml',
    'INSTRUMENTATION_STATUS: chunkIndex=0',
    'INSTRUMENTATION_STATUS: chunkCount=1',
    `INSTRUMENTATION_STATUS: payloadBase64=${Buffer.from(xml, 'utf8').toString('base64')}`,
    'INSTRUMENTATION_STATUS_CODE: 1',
    'INSTRUMENTATION_RESULT: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_RESULT: helperApiVersion=1',
    'INSTRUMENTATION_RESULT: ok=true',
    'INSTRUMENTATION_CODE: 0',
  ].join('\n');
}

export function androidSnapshotHelperScriptResponse(
  args: readonly string[],
  captureXml: () => string,
): string | undefined {
  const installedHelper = trustedInstalledSnapshotHelperResult(args);
  if (installedHelper) return installedHelper.stdout;
  if (isAndroidSnapshotHelperCapture(args)) return androidSnapshotHelperOutput(captureXml());
  return undefined;
}

/**
 * A command's install check that found the fixture helper current, for tests that call a launch
 * function directly. Each call returns a fresh check, as each command creates its own.
 */
export function currentInstallCheck(
  artifact: AndroidSnapshotHelperArtifact = ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
): AndroidSnapshotHelperInstallCheck {
  return createAndroidSnapshotHelperInstallCheck(async () => ({
    packageName: artifact.manifest.packageName,
    versionCode: artifact.manifest.versionCode,
    installedVersionCode: artifact.manifest.versionCode,
    installedSha256: artifact.manifest.sha256,
    installed: false,
    reason: 'current',
  }));
}
