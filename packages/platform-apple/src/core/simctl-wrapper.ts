import { createHash } from 'node:crypto';
import path from 'node:path';
import { resolveSelectedDeveloperDir } from '@agent-device/apple-runner';
import { hostFileLstatSync, readHostTextFileSync } from '@agent-device/host-kit/host-file';

const CORE_SIMULATOR_RESOURCES =
  '/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources';
export const CORE_SIMULATOR_INFO_PLIST = `${CORE_SIMULATOR_RESOURCES}/Info.plist`;
/** The system-owned binary that every Xcode's `simctl` wrapper execs. */
export const CORE_SIMULATOR_SIMCTL = `${CORE_SIMULATOR_RESOURCES}/bin/simctl`;

/**
 * SHA-256 of the Xcode 16 to 26 wrapper with an empty `EXPECTED_VERSION`. It runs `xcodebuild
 * -runFirstLaunch` on every call when the installed CoreSimulator merely differs from the version
 * it expects. Xcode 27's wrapper does so only for an older or missing one.
 */
const RERUNS_FIRST_LAUNCH_WRAPPER_SHA256 =
  '26ac0f01e2db813aac4bf0b29b9b18573d25d8d3dbcc12a3ce5efe134eba01ec';
const EXPECTED_VERSION_LINE = /^EXPECTED_VERSION="([^"]*)"$/m;
const BUNDLE_VERSION = /<key>CFBundleVersion<\/key>\s*<string>([^<]*)<\/string>/;
const DOTTED_VERSION = /^\d+(?:\.\d+)*$/;

export type SimctlWrapperFiles = Readonly<{
  readText(file: string): string;
  lstat(file: string): Readonly<{ isFile(): boolean; uid: number; mode: number }>;
}>;

const HOST_FILES: SimctlWrapperFiles = {
  readText: readHostTextFileSync,
  lstat: hostFileLstatSync,
};

/**
 * The selected developer dir when its `simctl` wrapper would run first launch although the
 * installed CoreSimulator is newer than it expects; `undefined` keeps the wrapper. Without
 * `chosenDir` the selection is the one `xcode-select` made. It reads the files on each call, so a
 * later Xcode install or selection applies to the next command.
 */
export function developerDirWithRedundantFirstLaunch(
  chosenDir: string | undefined,
  files: SimctlWrapperFiles = HOST_FILES,
): string | undefined {
  try {
    if (chosenDir !== undefined && !path.isAbsolute(chosenDir)) return undefined;
    const developerDir = resolveSelectedDeveloperDir(chosenDir);
    const expected = expectedVersion(files.readText(path.join(developerDir, 'usr/bin/simctl')));
    if (expected === undefined) return undefined;
    const installed = BUNDLE_VERSION.exec(files.readText(CORE_SIMULATOR_INFO_PLIST))?.[1];
    if (!isNewerVersion(installed, expected)) return undefined;
    return isSystemOwnedFile(files.lstat(CORE_SIMULATOR_SIMCTL)) ? developerDir : undefined;
  } catch {
    return undefined;
  }
}

function expectedVersion(wrapper: string): string | undefined {
  const template = wrapper.replace(EXPECTED_VERSION_LINE, 'EXPECTED_VERSION=""');
  const digest = createHash('sha256').update(template).digest('hex');
  if (digest !== RERUNS_FIRST_LAUNCH_WRAPPER_SHA256) return undefined;
  return EXPECTED_VERSION_LINE.exec(wrapper)?.[1];
}

function isNewerVersion(installed: string | undefined, expected: string): boolean {
  if (!installed || !DOTTED_VERSION.test(installed) || !DOTTED_VERSION.test(expected)) return false;
  const installedParts = installed.split('.').map(Number);
  const expectedParts = expected.split('.').map(Number);
  const length = Math.max(installedParts.length, expectedParts.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (installedParts[index] ?? 0) - (expectedParts[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

function isSystemOwnedFile(stat: ReturnType<SimctlWrapperFiles['lstat']>): boolean {
  return stat.isFile() && stat.uid === 0 && (stat.mode & 0o022) === 0;
}
