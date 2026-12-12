// Pack into a disposable root so the gate sees what xcodebuild receives without touching dist.
// Runner diagnostics refer to checkout lines. Preserve Swift declaration positions and check
// every Objective-C line. Only the macOS lane has swiftc to parse the packaged Swift as well.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCmdSync } from '@agent-device/host-kit/command';
import { SHARED_SNAPSHOT_BRIDGE_READER_FILENAMES } from '@agent-device/apple-runner';
import {
  PACKAGED_RUNNER_DIR,
  RUNNER_SOURCE_FILE,
  runnerSourceFailures,
} from './lib/packaged-runner-source.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const packageAppleRunnerScript = path.join(repoRoot, 'scripts/package-apple-runner-source.mjs');

function runnerSourceFilesUnder(root: string, relativeDir = ''): string[] {
  const entries = fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true });
  return entries.flatMap((entry) => {
    const relativePath = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) return runnerSourceFilesUnder(root, relativePath);
    return entry.isFile() && RUNNER_SOURCE_FILE.test(entry.name) ? [relativePath] : [];
  });
}

/**
 * Packages the runner into a disposable root. `apple/` is symlinked rather than copied: the
 * packager only reads it, and the output path it derives (`<root>/dist/apple/runner`) is what has
 * to land outside the checkout.
 */
function packageIntoScratchRoot(scratchRoot: string): string {
  fs.symlinkSync(path.join(repoRoot, 'apple'), path.join(scratchRoot, 'apple'), 'dir');
  runCmdSync(process.execPath, [packageAppleRunnerScript, '--root', scratchRoot, '--quiet']);
  return path.join(scratchRoot, PACKAGED_RUNNER_DIR);
}

function lineParityFailures(packagedRoot: string, relativePaths: readonly string[]): string[] {
  return relativePaths.flatMap((relativePath) =>
    runnerSourceFailures(
      repoRoot,
      path.join(PACKAGED_RUNNER_DIR, relativePath),
      fs.readFileSync(path.join(packagedRoot, relativePath), 'utf8'),
    ),
  );
}

/** The Swift compiler, or undefined on a host that has none. */
function findSwiftc(): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    const found = runCmdSync('xcrun', ['--find', 'swiftc'], { allowFailure: true });
    return found.exitCode === 0 && found.stdout.trim() !== '' ? found.stdout.trim() : undefined;
  } catch {
    // No `xcrun` on PATH at all: a macOS host without the command line tools.
    return undefined;
  }
}

/**
 * Parses each packaged file on its own, so a diagnostic names the file that caused it and one
 * file's top-level code cannot change how another is read.
 */
function swiftParseFailures(
  swiftc: string,
  packagedRoot: string,
  relativePaths: readonly string[],
  tmpDir: string,
): string[] {
  return relativePaths.flatMap((relativePath) => {
    const result = runCmdSync(swiftc, ['-parse', path.join(packagedRoot, relativePath)], {
      allowFailure: true,
      env: { ...process.env, TMPDIR: tmpDir },
    });
    if (result.exitCode === 0) return [];
    // Swift names the scratch copy it was handed; say where that file comes from instead.
    const detail = (result.stderr || result.stdout)
      .replaceAll(`${packagedRoot}${path.sep}`, `${PACKAGED_RUNNER_DIR}${path.sep}`)
      .trim();
    return [
      `${path.join(PACKAGED_RUNNER_DIR, relativePath)} does not parse after packaging:\n${detail}`,
    ];
  });
}

/**
 * The packaged UITests target finds the snapshot bridge reader and its shared full-screen header
 * through HEADER_SEARCH_PATHS. Resolve the packaged project's own search paths in the scratch
 * packaging layout: the package ships `apple/snapshot-bridge/` at its root, so at least one entry
 * must land on that directory and carry every file the runner includes by bare name.
 *
 * No other job would miss a broken search path: every xcodebuild lane (smoke-ios-run, smoke-macos,
 * xctest-nightly) compiles the checkout tree, and check-package's clean install never builds the
 * packaged runner — the first compile of that tree is a user's. This is that user's build test.
 */
function sharedHeaderFailures(packagedRoot: string): string[] {
  const project = fs.readFileSync(
    path.join(packagedRoot, 'AgentDeviceRunner', 'AgentDeviceRunner.xcodeproj', 'project.pbxproj'),
    'utf8',
  );
  const searchPath = /HEADER_SEARCH_PATHS = \(([\s\S]*?)\n\s*\);/.exec(project)?.[1];
  if (searchPath === undefined) {
    return [`${PACKAGED_RUNNER_DIR}: the packaged project declares no HEADER_SEARCH_PATHS.`];
  }
  const srcRoot = path.join(packagedRoot, 'AgentDeviceRunner');
  const resolvesToReader = searchPath
    .split(',')
    .map((entry) => entry.trim().replaceAll('"', ''))
    .filter((entry) => entry.startsWith('$(SRCROOT)/'))
    .some((entry) =>
      SHARED_SNAPSHOT_BRIDGE_READER_FILENAMES.every((filename) =>
        fs.existsSync(path.join(srcRoot, entry.replace('$(SRCROOT)', '.'), filename)),
      ),
    );
  if (!resolvesToReader) {
    return [
      `${PACKAGED_RUNNER_DIR}: no HEADER_SEARCH_PATHS entry resolves to every snapshot bridge reader file ` +
        `from ${path.join(PACKAGED_RUNNER_DIR, 'AgentDeviceRunner')} — a user's xcodebuild cannot compile the runner.`,
    ];
  }
  return [];
}

function main(): number {
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-device-packaged-swift-'));
  try {
    const packagedRoot = packageIntoScratchRoot(scratchRoot);
    const relativePaths = runnerSourceFilesUnder(packagedRoot);
    const swiftPaths = relativePaths.filter((file) => file.endsWith('.swift'));
    const swiftc = findSwiftc();
    const failures = [
      ...sharedHeaderFailures(packagedRoot),
      ...lineParityFailures(packagedRoot, relativePaths),
      ...(swiftc === undefined
        ? []
        : swiftParseFailures(swiftc, packagedRoot, swiftPaths, scratchRoot)),
    ];
    if (failures.length > 0) {
      process.stderr.write(`${failures.join('\n')}\n`);
      process.stdout.write(
        `packaged runner: ${failures.length} failure(s) over ${relativePaths.length} files.\n`,
      );
      return 1;
    }
    const parse =
      swiftc === undefined
        ? 'parse skipped, no Swift toolchain on this host'
        : `all ${swiftPaths.length} Swift files parse under swiftc -parse`;
    process.stdout.write(
      `packaged runner: ok — ${relativePaths.length} files pass comment and line ` +
        `checks; ${parse}.\n`,
    );
    return 0;
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main());
