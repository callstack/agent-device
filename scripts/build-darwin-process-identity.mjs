// #2376: builds the Darwin process-identity addon as one universal (arm64 + x86_64) N-API bundle.
//
// This runs inside `pnpm build`, so the local CLI and the release pipeline (release:prepare calls
// the same build on its macos build host) produce the identical artifact from the same reviewed
// source. The published package ships the prebuilt binary, so a consumer install compiles nothing;
// no workflow changes and no npm dependencies are involved — only the system clang and the
// headers of the Node running the build. Non-macOS builds skip: the addon is loaded only on
// darwin, and every other platform answers identity from /proc or the process table.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'packages', 'host-kit', 'native', 'darwin-process-identity.c');
const outputDir = path.join(root, 'native');
const output = path.join(outputDir, 'darwin-process-identity.node');

function nodeIncludeDir() {
  // Headers live beside the real executable; the configuration prefix is the fallback.
  const candidates = [
    path.resolve(path.dirname(process.execPath), '..', 'include', 'node'),
    path.join(
      execFileSync(process.execPath, ['-p', 'process.config.variables.node_prefix'], {
        encoding: 'utf8',
      }).trim(),
      'include',
      'node',
    ),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'node_api.h'))) return candidate;
  }
  throw new Error(
    `node_api.h not found under ${candidates.join(' or ')}; the running Node install must ship its headers`,
  );
}

function main() {
  if (process.platform !== 'darwin') {
    console.log('darwin-process-identity: skipped (not macOS)');
    return;
  }
  if (!fs.existsSync(source)) throw new Error(`missing source: ${source}`);
  const include = nodeIncludeDir();
  fs.mkdirSync(outputDir, { recursive: true });
  // One clang invocation produces the universal binary: both architectures from the same source.
  execFileSync(
    'clang',
    [
      '-dynamiclib',
      '-O2',
      '-fPIC',
      '-Wall',
      '-Werror',
      '-undefined',
      'dynamic_lookup',
      '-arch',
      'arm64',
      '-arch',
      'x86_64',
      '-mmacosx-version-min=10.15',
      '-I',
      include,
      '-o',
      output,
      source,
    ],
    { stdio: 'inherit' },
  );
  console.log(`darwin-process-identity: built ${path.relative(root, output)} (universal)`);
}

main();
