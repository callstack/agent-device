/**
 * The release asset name one Xcode build asks for. Xcode 27 keeps the unsuffixed name that released
 * clients request. Xcode 26 names its own build. Any other Xcode has no release runner.
 */
export function runnerReleaseAssetStem(
  packageVersion: string,
  xcode: { xcodeVersion: string; xcodeBuildVersion: string },
): string | undefined {
  const stem = `agent-device-ios-local-runner-${packageVersion}`;
  if (/^27(?:\.|$)/.test(xcode.xcodeVersion)) return stem;
  if (/^26(?:\.|$)/.test(xcode.xcodeVersion) && /^[0-9A-Za-z]+$/.test(xcode.xcodeBuildVersion)) {
    return `${stem}-${xcode.xcodeBuildVersion}`;
  }
  return undefined;
}
