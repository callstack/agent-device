import type { AndroidSnapshotHelperArtifact } from '@agent-device/platform-android/mechanics';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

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
): { exitCode: number; stdout: string; stderr: string } | undefined {
  if (
    args.join(' ') ===
    `shell cmd package list packages --show-versioncode ${SNAPSHOT_HELPER_PACKAGE}`
  ) {
    return {
      exitCode: 0,
      stdout: `package:${SNAPSHOT_HELPER_PACKAGE} versionCode:${ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT.manifest.versionCode}\n`,
      stderr: '',
    };
  }
  if (args.join(' ') === `shell pm path ${SNAPSHOT_HELPER_PACKAGE}`) {
    return {
      exitCode: 0,
      stdout: `package:/data/app/${SNAPSHOT_HELPER_PACKAGE}/base.apk\n`,
      stderr: '',
    };
  }
  if (
    args[0] === 'pull' &&
    args[1] === `/data/app/${SNAPSHOT_HELPER_PACKAGE}/base.apk` &&
    args[2]
  ) {
    fs.copyFileSync(SNAPSHOT_HELPER_FIXTURE_APK_PATH, args[2]);
    return { exitCode: 0, stdout: '1 file pulled\n', stderr: '' };
  }
  return undefined;
}

export function androidSnapshotHelperOutput(
  xml: string,
  options: { pixelDensity?: number } = {},
): string {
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
    ...(options.pixelDensity === undefined
      ? []
      : [`INSTRUMENTATION_RESULT: pixelDensity=${options.pixelDensity}`]),
    'INSTRUMENTATION_CODE: 0',
  ].join('\n');
}
