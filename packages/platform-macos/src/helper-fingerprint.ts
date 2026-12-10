import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  hostFileStat,
  readHostBinaryFile,
  readHostDirectory,
  realHostPathSync,
} from '@agent-device/host-kit/host-file';
import { isSourceCheckoutProjectRoot } from '@agent-device/host-kit/version';
import type { MacOsToolbox } from './toolbox.ts';

/** The symlink `xcode-select -s` writes. */
const XCODE_SELECT_LINK_PATH = '/var/db/xcode_select_link';

/**
 * Where `swift` sits under an Xcode developer dir, the Command Line Tools, or an `Xcode.app`, and
 * where an Xcode bundle keeps its version file relative to the same dir.
 */
const SWIFT_TOOLCHAIN_LAYOUTS = [
  {
    compiler: 'Toolchains/XcodeDefault.xctoolchain/usr/bin/swift',
    bundleVersion: '../version.plist',
  },
  { compiler: 'usr/bin/swift' },
  {
    compiler: 'Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swift',
    bundleVersion: 'Contents/version.plist',
  },
];

let remembered: { inputs: string; fingerprint: string } | undefined;

/**
 * The fingerprint the installed helper must carry, and whether it does. A remembered fingerprint
 * answers only while its inputs are unchanged and the installed helper carries it. Every other call
 * reads the sources and asks the compiler, so a build records what it compiles.
 */
export async function resolveMacOsHelperFingerprint(
  box: MacOsToolbox,
  packageRoot: string,
  isInstalled: (fingerprint: string) => Promise<boolean>,
): Promise<{ fingerprint: string; installed: boolean }> {
  const inputs = await readFingerprintInputs(box, packageRoot);
  const known = remembered;
  if (known && known.inputs === inputs && (await isInstalled(known.fingerprint))) {
    return { fingerprint: known.fingerprint, installed: true };
  }
  const { fingerprint, compilerAnswered } = await computeMacOsHelperFingerprint(box, packageRoot);
  remembered = inputs && compilerAnswered ? { inputs, fingerprint } : undefined;
  return { fingerprint, installed: await isInstalled(fingerprint) };
}

/**
 * Identifies what a fingerprint is read from, and is taken before that read. An installed package's
 * sources change only with its version, which replaces the daemon; a checkout's are stamped on every
 * call. Undefined when no compiler identifies the toolchain selection: nothing is remembered then.
 */
async function readFingerprintInputs(
  box: MacOsToolbox,
  packageRoot: string,
): Promise<string | undefined> {
  if (!box.tools.developerDir) return undefined;
  const compiler = await stampSelectedSwiftCompiler(await box.tools.developerDir());
  if (!compiler) return undefined;
  const isCheckout = isSourceCheckoutProjectRoot(path.resolve(packageRoot, '..', '..', '..'));
  const sources = isCheckout
    ? await Promise.all((await listMacOsHelperSourceFiles(packageRoot)).map(stampFile))
    : [];
  return JSON.stringify([packageRoot, compiler, sources]);
}

/** The compiler, and its Xcode bundle's version file where there is one. */
async function stampSelectedSwiftCompiler(
  override: string | undefined,
): Promise<string[] | undefined> {
  const developerDir = resolveSelectedDeveloperDir(override);
  if (!developerDir) return undefined;
  for (const { compiler, bundleVersion } of SWIFT_TOOLCHAIN_LAYOUTS) {
    const compilerStamp = await stampFileIfPresent(path.join(developerDir, compiler));
    if (!compilerStamp) continue;
    const bundleStamp =
      bundleVersion && (await stampFileIfPresent(path.join(developerDir, bundleVersion)));
    return bundleStamp ? [compilerStamp, bundleStamp] : [compilerStamp];
  }
  return undefined;
}

function resolveSelectedDeveloperDir(override: string | undefined): string | undefined {
  try {
    return realHostPathSync(override ?? XCODE_SELECT_LINK_PATH);
  } catch {
    return undefined;
  }
}

async function stampFileIfPresent(filePath: string): Promise<string | undefined> {
  return await stampFile(filePath).catch(() => undefined);
}

async function stampFile(filePath: string): Promise<string> {
  const { dev, ino, size, mtimeMs } = await hostFileStat(filePath);
  return `${filePath}:${dev}:${ino}:${size}:${mtimeMs}`;
}

async function listMacOsHelperSourceFiles(root: string): Promise<string[]> {
  const entries = await readHostDirectory(root, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(root, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.build') return [];
        return await listMacOsHelperSourceFiles(entryPath);
      }
      if (!entry.isFile()) return [];
      if (!entry.name.endsWith('.swift') && entry.name !== 'Package.swift') return [];
      return [entryPath];
    }),
  );
  return files.flat().sort();
}

async function computeMacOsHelperFingerprint(
  box: MacOsToolbox,
  packageRoot: string,
): Promise<{ fingerprint: string; compilerAnswered: boolean }> {
  const files = await listMacOsHelperSourceFiles(packageRoot);
  const hash = createHash('sha256');
  for (const filePath of files) {
    hash.update(path.relative(packageRoot, filePath));
    hash.update('\0');
    hash.update(await readHostBinaryFile(filePath));
    hash.update('\0');
  }
  const swiftVersion = await box.tools.runCommand('swift', ['--version'], {
    allowFailure: true,
    cwd: packageRoot,
    timeoutMs: 10_000,
  });
  hash.update('swift-version');
  hash.update('\0');
  hash.update(swiftVersion.stdout || swiftVersion.stderr || `exit:${swiftVersion.exitCode}`);
  hash.update('\0');
  return { fingerprint: hash.digest('hex'), compilerAnswered: swiftVersion.exitCode === 0 };
}
