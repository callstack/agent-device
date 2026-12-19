// #2376: builds the Darwin process-identity addon as one universal (arm64 + x86_64) N-API bundle.
// `pnpm build` runs it, so the published package ships the prebuilt binary and a consumer install
// compiles nothing; non-macOS builds skip — the addon loads only on darwin.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'packages', 'host-kit', 'native', 'darwin-process-identity.c');
const outputDir = path.join(root, 'native');
const output = path.join(outputDir, 'darwin-process-identity.node');

const COMPILER_OPTIONS = [
  '-dynamiclib',
  '-O2',
  '-fPIC',
  '-Wall',
  '-Werror',
  '-undefined',
  'dynamic_lookup',
  '-mmacosx-version-min=10.15',
];
const UNIVERSAL_ARCH_FLAGS = ['-arch', 'arm64', '-arch', 'x86_64'];

function nodeIncludeDir() {
  // Headers live beside the real executable; the configuration prefix is the fallback.
  const prefix = process.config?.variables?.node_prefix;
  const candidates = [
    path.resolve(path.dirname(process.execPath), '..', 'include', 'node'),
    ...(typeof prefix === 'string' && prefix.length > 0
      ? [path.join(prefix, 'include', 'node')]
      : []),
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
  const include = nodeIncludeDir();
  fs.mkdirSync(outputDir, { recursive: true });
  execFileSync(
    'clang',
    [...COMPILER_OPTIONS, ...UNIVERSAL_ARCH_FLAGS, '-I', include, '-o', output, source],
    { stdio: 'inherit' },
  );
  console.log(`darwin-process-identity: built ${path.relative(root, output)} (universal)`);
}

main();
