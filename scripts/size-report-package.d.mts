// Type surface for the plain-Node size-report module (it must stay runnable by bare `node`, so
// it is not in the typechecked program). TypeScript resolves this file when a checked module
// imports `./size-report-package.mjs`; keep it in step with the exports there.
export type NpmPackEntry = Readonly<{ path: string; size: number }>;
export function packageManagerCommand(
  name: 'npm' | 'pnpm',
  runtime?: Pick<NodeJS.Process, 'platform' | 'execPath' | 'env'>,
): [string, ...string[]];
export function assertSnapshotBridgeAssets(presentPaths: Iterable<string>, context: string): void;
export function assertBundledLicenseNotices(
  entries: readonly NpmPackEntry[],
  options?: Readonly<{ noticesRoot?: string; context?: string }>,
): void;
export function assertPublishPackageContents(
  entries: readonly NpmPackEntry[],
  options?: Readonly<{
    noticesRoot?: string;
    repoRoot?: string;
    requireSnapshotBridge?: boolean;
  }>,
): void;

type NpmPack = Readonly<{
  filename: string;
  size: number;
  unpackedSize: number;
  files: readonly NpmPackEntry[];
}>;
type PackedArchive = NpmPack & { readonly tarballPath: string };

export function parseNpmPackOutput(stdout: string): NpmPack;
export function packNpmArchive(root: string, destination: string, npmCache: string): PackedArchive;
/** Pack with `--ignore-scripts` to avoid re-entering prepack, then keep the smaller gzip. */
export function packRelease(
  root: string,
  destination: string,
  npmCache: string,
): Promise<PackedArchive>;
