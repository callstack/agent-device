import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import type { AndroidAdbExecutor, AndroidAdbExecutorResult } from '../../adb-executor.ts';
import type { AndroidSnapshotHelperArtifact } from '../../snapshot-helper-types.ts';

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
    minSdk: 23,
    targetSdk: 36,
    outputFormat: 'uiautomator-xml',
    statusProtocol: 'android-snapshot-helper-v1',
  },
};

export function trustedInstalledSnapshotHelperResult(
  args: readonly string[],
  artifact: {
    apkPath: string;
    manifest: { packageName: string; versionCode: number };
  } = ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
): AndroidAdbExecutorResult | undefined {
  const packageName = artifact.manifest.packageName;
  if (args.join(' ').includes('dumpsys package') && args.includes(packageName)) {
    return {
      exitCode: 0,
      stdout: `Package [${packageName}] (0):\n    versionCode=${artifact.manifest.versionCode}\n`,
      stderr: '',
    };
  }
  if (args.join(' ') === `shell pm path ${packageName}`) {
    return { exitCode: 0, stdout: `package:/data/app/${packageName}/base.apk\n`, stderr: '' };
  }
  if (args[0] === 'pull' && args[1] === `/data/app/${packageName}/base.apk` && args[2]) {
    fs.copyFileSync(artifact.apkPath, args[2]);
    return { exitCode: 0, stdout: '1 file pulled\n', stderr: '' };
  }
  return undefined;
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
