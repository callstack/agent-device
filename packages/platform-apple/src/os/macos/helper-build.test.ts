import { bindTestCommandHost } from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { mkdtempForTest } from '../../__tests__/tmp-dir.ts';

bindTestCommandHost();

// Getting to the macOS helper binary means answering three host facts first: where the Swift package
// sits relative to this module, under which home the install directory lives, and which Xcode
// `xcode-select` names. A Linux coverage runner cannot answer them the way a macOS checkout does, so
// those lookups are declared here while the source-tree walk, the fingerprint, the build, the
// install, and the manifest round trip all run for real against a scratch tree. Only the Swift
// toolchain itself is doubled, at the seam the helper modules consume it, because what is under test
// is which work the freshness decision costs — not what the compiler prints.
const layout = vi.hoisted(() => ({
  home: '',
  repoRoot: '',
  packageRoot: '',
  xcodeSelection: undefined as string | undefined,
  swiftVersion: { exitCode: 0, stdout: '' },
  versionProbes: 0,
  sourceReads: [] as string[],
  swiftBuildCalls: [] as string[],
  helperCommands: [] as string[],
}));

vi.mock('node:url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:url')>();
  return {
    ...actual,
    fileURLToPath: (url: Parameters<typeof actual.fileURLToPath>[0]) => {
      const href = (typeof url === 'string' ? url : url.href).replace(/\?.*$/, '');
      if (/\/os\/macos\/helper\.(?:ts|js)$/.test(href)) {
        // A packaged copy of the module below the repo root, which is how the published layout
        // sits relative to `apple/macos-helper`.
        return `${layout.repoRoot}/dist/packages/platform-apple/src/os/macos/helper.js`;
      }
      return actual.fileURLToPath(url);
    },
  };
});

vi.mock('@agent-device/host-kit/host-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/host-file')>();
  return {
    ...actual,
    hostHomeDirectory: () => layout.home,
    readHostBinaryFile: async (filePath: string) => {
      layout.sourceReads.push(filePath);
      return await actual.readHostBinaryFile(filePath);
    },
    realHostPathSync: (filePath: string) => {
      if (filePath !== '/var/db/xcode_select_link') return actual.realHostPathSync(filePath);
      if (layout.xcodeSelection === undefined) throw new Error('no Xcode is selected');
      return layout.xcodeSelection;
    },
  };
});

vi.mock('@agent-device/host-kit/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/process')>();
  // The helper is a macOS-only build and the lane that scores this file runs on Linux.
  return { ...actual, hostPlatform: () => 'darwin' };
});

vi.mock('../../core/tool-provider.ts', async (importOriginal) => {
  const { default: fsPromises } = await import('node:fs/promises');
  const { default: pathLib } = await import('node:path');
  const actual = await importOriginal<typeof import('../../core/tool-provider.ts')>();
  return {
    ...actual,
    runAppleToolCommand: async (cmd: string, args: string[]) => {
      if (cmd === 'swift' && args[0] === '--version') {
        layout.versionProbes += 1;
        return { ...layout.swiftVersion, stderr: '' };
      }
      if (cmd === 'swift' && args[0] === 'build') {
        layout.swiftBuildCalls.push([cmd, ...args].join(' '));
        // A release build leaves its product exactly where the install step expects to find it.
        const binaryPath = pathLib.join(
          layout.packageRoot,
          '.build',
          'release',
          'agent-device-macos-helper',
        );
        await fsPromises.mkdir(pathLib.dirname(binaryPath), { recursive: true });
        await fsPromises.writeFile(
          binaryPath,
          `// helper build ${layout.swiftBuildCalls.length}\n`,
        );
        return { exitCode: 0, stdout: 'Build complete!', stderr: '' };
      }
      layout.helperCommands.push([cmd, ...args].join(' '));
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: { bundleId: 'com.example.Finder', appName: 'Finder', pid: 4242 },
        }),
        stderr: '',
      };
    },
  };
});

const scratchRoot = await mkdtempForTest('agent-device-macos-helper-build-');
layout.home = path.join(scratchRoot, 'home');

// Imported after the mocks above and once the scratch home is known, because the install root is a
// module-level constant resolved against the home directory.
const { resolveFrontmostMacOsApp } = await import('./helper.ts');

const installedHelperPath = path.join(
  layout.home,
  '.agent-device',
  'macos-helper',
  'current',
  'agent-device-macos-helper',
);
const installedManifestPath = path.join(
  layout.home,
  '.agent-device',
  'macos-helper',
  'current',
  'manifest.json',
);

function sourcePath(...segments: string[]): string {
  return path.join(layout.packageRoot, ...segments);
}

/** A helper command is the freshness entry point: it cannot answer without a fingerprint. */
async function askTheHelperForTheFrontmostApp(): Promise<void> {
  const frontmost = await resolveFrontmostMacOsApp(process.env);
  assert.equal(frontmost.bundleId, 'com.example.Finder');
  // The command runs the binary the freshness check just settled on, not a rebuild.
  assert.equal(layout.helperCommands.at(-1), `${installedHelperPath} app frontmost`);
}

/** What one helper command paid to decide that the installed helper is current. */
async function costOfOneCommand(): Promise<{ reads: number; probes: number; builds: number }> {
  const reads = layout.sourceReads.length;
  const probes = layout.versionProbes;
  const builds = layout.swiftBuildCalls.length;
  await askTheHelperForTheFrontmostApp();
  return {
    reads: layout.sourceReads.length - reads,
    probes: layout.versionProbes - probes,
    builds: layout.swiftBuildCalls.length - builds,
  };
}

const REUSED = { reads: 0, probes: 0, builds: 0 };
/** The seeded tree has three build inputs. */
const REBUILT = { reads: 3, probes: 1, builds: 1 };
const REREAD = { reads: 3, probes: 1, builds: 0 };

function swiftVersion(version: string): { exitCode: number; stdout: string } {
  return { exitCode: 0, stdout: `Swift version ${version}, target: arm64-apple-darwin\n` };
}

async function seedDeveloperDir(name: string, compiler = 'swift-frontend\n'): Promise<string> {
  const developerDir = path.join(path.dirname(layout.repoRoot), name, 'Contents', 'Developer');
  const binDir = path.join(developerDir, 'Toolchains', 'XcodeDefault.xctoolchain', 'usr', 'bin');
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(path.join(binDir, 'swift'), compiler);
  return developerDir;
}

/** A checkout keeps the daemon's own source beside the helper package; an installed package does not. */
async function seedCheckoutMarker(): Promise<void> {
  await fs.mkdir(path.join(layout.repoRoot, 'src'), { recursive: true });
  await fs.writeFile(path.join(layout.repoRoot, 'src', 'daemon.ts'), '');
}

async function becomeInstalledPackage(): Promise<void> {
  await fs.rm(path.join(layout.repoRoot, 'src'), { recursive: true });
}

async function installedFingerprint(): Promise<string> {
  const manifest = JSON.parse(await fs.readFile(installedManifestPath, 'utf8')) as {
    fingerprint?: unknown;
  };
  assert.equal(typeof manifest.fingerprint, 'string');
  return manifest.fingerprint as string;
}

const savedHelperEnv = process.env.AGENT_DEVICE_MACOS_HELPER_BIN;
const savedDeveloperDir = process.env.DEVELOPER_DIR;
let caseNumber = 0;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(async () => {
  // A configured override path would short-circuit the freshness check the tests are about.
  delete process.env.AGENT_DEVICE_MACOS_HELPER_BIN;
  delete process.env.DEVELOPER_DIR;
  // A fresh tree per test, so nothing an earlier test taught the helper answers for this one.
  caseNumber += 1;
  layout.repoRoot = path.join(scratchRoot, `case-${caseNumber}`, 'repo');
  layout.packageRoot = path.join(layout.repoRoot, 'apple', 'macos-helper');
  layout.swiftVersion = swiftVersion('6.2');
  layout.versionProbes = 0;
  layout.sourceReads.length = 0;
  layout.swiftBuildCalls.length = 0;
  layout.helperCommands.length = 0;
  await fs.rm(layout.home, { recursive: true, force: true });
  await fs.mkdir(sourcePath('Sources', 'Nested'), { recursive: true });
  await fs.mkdir(layout.home, { recursive: true });
  layout.xcodeSelection = await seedDeveloperDir('Xcode.app');
  await Promise.all([
    seedCheckoutMarker(),
    fs.writeFile(path.join(layout.repoRoot, 'package.json'), '{"name":"agent-device"}\n'),
    fs.writeFile(sourcePath('Package.swift'), '// swift-tools-version: 6.2\n'),
    fs.writeFile(sourcePath('Sources', 'Main.swift'), 'let x = 1\n'),
    fs.writeFile(sourcePath('Sources', 'Nested', 'Traversal.swift'), 'let depth = 0\n'),
    fs.writeFile(sourcePath('Sources', 'notes.txt'), 'not build input\n'),
  ]);
});

afterEach(() => {
  restoreEnv('AGENT_DEVICE_MACOS_HELPER_BIN', savedHelperEnv);
  restoreEnv('DEVELOPER_DIR', savedDeveloperDir);
});

test('the macOS helper builds once per unchanged source tree and rebuilds when a source changes', async () => {
  // With no manifest to compare against, the first command builds, installs, and records what the
  // source tree looked like when it did.
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(layout.swiftBuildCalls, [
    `swift build -c release --package-path ${layout.packageRoot}`,
  ]);
  assert.equal((await fs.readFile(installedHelperPath)).toString(), '// helper build 1\n');
  assert.equal(((await fs.stat(installedHelperPath)).mode & 0o777).toString(8), '755');
  const firstFingerprint = await installedFingerprint();
  assert.match(firstFingerprint, /^[0-9a-f]{64}$/);

  // An unchanged tree reads no source, asks no compiler, and builds nothing.
  assert.deepEqual(await costOfOneCommand(), REUSED);
  assert.equal(await installedFingerprint(), firstFingerprint);

  // A source two directories deep is build input, so changing it has to cost a rebuild.
  await fs.appendFile(sourcePath('Sources', 'Nested', 'Traversal.swift'), 'let depth = 1\n');
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.notEqual(await installedFingerprint(), firstFingerprint);

  await fs.writeFile(sourcePath('Sources', 'Added.swift'), 'let added = true\n');
  assert.deepEqual(await costOfOneCommand(), { reads: 4, probes: 1, builds: 1 });

  await fs.rm(sourcePath('Sources', 'Added.swift'));
  assert.deepEqual(await costOfOneCommand(), REBUILT);

  // `Package.swift` earns its place in the fingerprint by name, not by the `.swift` suffix.
  await fs.appendFile(sourcePath('Package.swift'), '// bumped a dependency\n');
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(await costOfOneCommand(), REUSED);
});

test('the macOS helper fingerprint ignores build output, non-Swift files, and anything that is not a file', async () => {
  await askTheHelperForTheFrontmostApp();

  // Stale compiler output, including a Swift file, under the ignored build directory.
  await fs.mkdir(sourcePath('.build', 'checkouts', 'Dependency', 'Sources'), { recursive: true });
  await fs.writeFile(
    sourcePath('.build', 'checkouts', 'Dependency', 'Sources', 'Generated.swift'),
    '// emitted\n',
  );
  // A file inside a source directory that the Swift compiler never compiles.
  await fs.writeFile(sourcePath('Sources', 'README.md'), '# notes\n');
  // A symlink in a source directory: neither a directory to descend into nor a file to hash.
  await fs.symlink(sourcePath('Sources', 'Main.swift'), sourcePath('Sources', 'Linked.swift'));

  assert.deepEqual(await costOfOneCommand(), REUSED);
});

test('the macOS helper asks the compiler again when the toolchain selection changes', async () => {
  await askTheHelperForTheFrontmostApp();

  // The request's own DEVELOPER_DIR.
  process.env.DEVELOPER_DIR = await seedDeveloperDir('Xcode-beta.app');
  layout.swiftVersion = swiftVersion('6.3');
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(await costOfOneCommand(), REUSED);

  // The host's `xcode-select` choice.
  delete process.env.DEVELOPER_DIR;
  layout.xcodeSelection = await seedDeveloperDir('Xcode-next.app');
  layout.swiftVersion = swiftVersion('6.4');
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(await costOfOneCommand(), REUSED);

  // An Xcode updated in place, under the same path.
  await seedDeveloperDir('Xcode-next.app', 'updated swift-frontend\n');
  layout.swiftVersion = swiftVersion('6.5');
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(await costOfOneCommand(), REUSED);

  // A selection with no compiler to identify it leaves nothing to compare, so each command asks.
  layout.xcodeSelection = undefined;
  assert.deepEqual(await costOfOneCommand(), REREAD);
  assert.deepEqual(await costOfOneCommand(), REREAD);
});

test('the macOS helper asks the compiler again when its Xcode bundle version file changes', async () => {
  const versionFile = path.join(layout.xcodeSelection as string, '..', 'version.plist');
  await fs.writeFile(versionFile, 'build 1\n');
  await askTheHelperForTheFrontmostApp();
  assert.deepEqual(await costOfOneCommand(), REUSED);
  const { atime, mtime } = await fs.stat(versionFile);

  // A replaced bundle: another file under the same path, with the same size and modification time.
  await fs.writeFile(`${versionFile}.next`, 'build 2\n');
  await fs.utimes(`${versionFile}.next`, atime, mtime);
  await fs.rename(`${versionFile}.next`, versionFile);
  layout.swiftVersion = swiftVersion('6.3');
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(await costOfOneCommand(), REUSED);

  // The same file with a new modification time costs one probe.
  await fs.utimes(versionFile, atime, new Date(mtime.getTime() + 2_000));
  assert.deepEqual(await costOfOneCommand(), REREAD);
  assert.deepEqual(await costOfOneCommand(), REUSED);
});

test('the macOS helper reuses its fingerprint under a developer dir with no bundle version file', async () => {
  const commandLineTools = path.join(path.dirname(layout.repoRoot), 'CommandLineTools');
  await fs.mkdir(path.join(commandLineTools, 'usr', 'bin'), { recursive: true });
  await fs.writeFile(path.join(commandLineTools, 'usr', 'bin', 'swift'), 'swift-frontend\n');
  layout.xcodeSelection = commandLineTools;

  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(await costOfOneCommand(), REUSED);
});

test('the macOS helper asks again after a failed compiler version probe', async () => {
  layout.swiftVersion = { exitCode: 1, stdout: '' };
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(await costOfOneCommand(), REREAD);

  layout.swiftVersion = swiftVersion('6.2');
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(await costOfOneCommand(), REUSED);
});

test('the macOS helper checks the shared manifest and executable on every command', async () => {
  await askTheHelperForTheFrontmostApp();
  const ownFingerprint = await installedFingerprint();

  // Another checkout installs its helper over the shared one.
  await fs.writeFile(installedManifestPath, '{"fingerprint":"another-checkout"}\n');
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.equal(await installedFingerprint(), ownFingerprint);

  await fs.rm(installedHelperPath);
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.deepEqual(await costOfOneCommand(), REUSED);
});

test('an installed package reads its helper sources again only to replace the shared helper', async () => {
  await becomeInstalledPackage();
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  const firstFingerprint = await installedFingerprint();

  // Its sources change only with its version, so an unchanged install never walks them again.
  await fs.appendFile(sourcePath('Sources', 'Main.swift'), 'let patched = true\n');
  assert.deepEqual(await costOfOneCommand(), REUSED);

  // A rebuild records the bytes it compiles, not the remembered ones.
  await fs.writeFile(installedManifestPath, '{"fingerprint":"another-checkout"}\n');
  assert.deepEqual(await costOfOneCommand(), REBUILT);
  assert.notEqual(await installedFingerprint(), firstFingerprint);
});

test('a configured macOS helper binary skips the fingerprint and the build', async () => {
  const configured = path.join(layout.repoRoot, 'configured-helper');
  await fs.writeFile(configured, '#!/bin/sh\n', { mode: 0o755 });
  process.env.AGENT_DEVICE_MACOS_HELPER_BIN = configured;

  await resolveFrontmostMacOsApp(process.env);

  assert.deepEqual(layout.helperCommands, [`${configured} app frontmost`]);
  assert.deepEqual(layout.sourceReads, []);
  assert.equal(layout.versionProbes, 0);
  assert.deepEqual(layout.swiftBuildCalls, []);
});
