/** Xcode 26 embeds XCTest in the runner, so its archive is more than twice the Xcode 27 size. */
export function isXcode26(xcodeVersion: string): boolean {
  return /^26(?:\.|$)/.test(xcodeVersion);
}

/**
 * The release asset name one Xcode build asks for. Xcode 27 keeps the unsuffixed name that released
 * clients request. Xcode 26 names its own build. Any other Xcode has no release runner: add a later
 * Xcode here before the release image changes to it, or packaging fails.
 */
export function runnerReleaseAssetStem(
  packageVersion: string,
  xcode: { xcodeVersion: string; xcodeBuildVersion: string },
): string | undefined {
  const stem = `agent-device-ios-local-runner-${packageVersion}`;
  if (/^27(?:\.|$)/.test(xcode.xcodeVersion)) return stem;
  if (isXcode26(xcode.xcodeVersion) && /^[0-9A-Za-z]+$/.test(xcode.xcodeBuildVersion)) {
    return `${stem}-${xcode.xcodeBuildVersion}`;
  }
  return undefined;
}
