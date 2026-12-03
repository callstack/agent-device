import fs from 'node:fs';
import type { AndroidAdbExecutorResult } from './adb-executor.ts';

export function trustedInstalledSnapshotHelperResult(
  args: readonly string[],
  artifact: {
    apkPath: string;
    manifest: { packageName: string; versionCode: number };
  },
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
