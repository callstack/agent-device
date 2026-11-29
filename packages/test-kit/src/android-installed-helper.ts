import fs from 'node:fs';

type AdbResult = { exitCode: number; stdout: string; stderr: string };

type InstalledHelperArtifact = {
  readonly apkPath: string;
  readonly manifest: { readonly packageName: string; readonly versionCode: number };
};

export function installedAndroidHelperApkPath(packageName: string): string {
  return `/data/app/~~fixture==/${packageName}-1==/base.apk`;
}

/**
 * Answers the reads that prove the installed helper is the bundled artifact: its versionCode, its
 * base APK path, and a pull of that APK, which copies the artifact's bytes. Any other call is
 * `undefined`, so the caller's fake answers it.
 */
export function answerInstalledAndroidHelperRead(
  args: readonly string[],
  artifact: InstalledHelperArtifact,
): AdbResult | undefined {
  const { packageName, versionCode } = artifact.manifest;
  const remotePath = installedAndroidHelperApkPath(packageName);
  if (args.join(' ') === `shell cmd package list packages --show-versioncode ${packageName}`) {
    return ok(`package:${packageName} versionCode:${versionCode}`);
  }
  if (args.join(' ') === `shell pm path ${packageName}`) return ok(`package:${remotePath}\n`);
  if (args[0] === 'pull' && args[1] === remotePath && args[2]) {
    fs.copyFileSync(artifact.apkPath, args[2]);
    return ok('');
  }
  return undefined;
}

function ok(stdout: string): AdbResult {
  return { exitCode: 0, stdout, stderr: '' };
}
