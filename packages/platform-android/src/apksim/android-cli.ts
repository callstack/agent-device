import path from 'node:path';
import { commandExecutablePaths } from '@agent-device/host-kit/command';
import { lstatIfPresent } from '@agent-device/host-kit/file';
import { readHostTextFile, realHostPathSync } from '@agent-device/host-kit/host-file';
import { AppError } from '@agent-device/kernel/errors';

/**
 * The Android CLI on the PATH of the host bound to this command. The deprecated SDK Tools package installs an
 * unrelated command with the same name, so lookup passes over that package.
 */
export async function resolveAndroidCli(): Promise<string> {
  let deprecated: string | undefined;
  for await (const executable of commandExecutablePaths('android')) {
    if (!(await belongsToSdkTools(executable))) return executable;
    deprecated ??= executable;
  }
  throw new AppError(
    'TOOL_MISSING',
    'Install the Android CLI with apksim support.',
    deprecated === undefined
      ? undefined
      : {
          hint: `PATH has only the deprecated SDK Tools command: ${deprecated}. Add the Android CLI to PATH, then restart the daemon.`,
        },
  );
}

async function belongsToSdkTools(executable: string): Promise<boolean> {
  const manifest = path.join(path.dirname(realHostPathSync(executable)), 'source.properties');
  if (!lstatIfPresent(manifest)?.isFile()) return false;
  return /^Pkg\.Path=tools\s*$/m.test(await readHostTextFile(manifest));
}
