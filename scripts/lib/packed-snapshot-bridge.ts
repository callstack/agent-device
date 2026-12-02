const binaryEntry = 'package/dist/apple/snapshot-bridge/snapshot-bridge';
const manifestEntry = 'package/dist/apple/snapshot-bridge/manifest.json';

export const PACKED_SNAPSHOT_BRIDGE_ENTRIES = [binaryEntry, manifestEntry] as const;

export function assertPackedSnapshotBridgeEntries(listing: string, tarball: string): void {
  const lines = listing.trim().split('\n');
  for (const entry of PACKED_SNAPSHOT_BRIDGE_ENTRIES) {
    const matches = lines.filter((line) => line.endsWith(` ${entry}`));
    const mode = entry === binaryEntry ? '-rwxr-xr-x ' : '-';
    if (matches.length !== 1 || !matches[0]?.startsWith(mode)) {
      const expected = entry === binaryEntry ? 'regular 0755 entry' : 'regular entry';
      throw new Error(`Expected one ${expected} for ${entry} in ${tarball}`);
    }
  }
}
