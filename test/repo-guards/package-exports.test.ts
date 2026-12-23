import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';

const repoRoot = process.cwd();

const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  exports: Record<string, { import: string; types: string }>;
};

type OutputOptions = {
  chunkFileNames?: (chunk: { name: string; moduleIds: string[] }) => string;
};

// The tsdown build is what actually emits the files package.json points at, so a
// subpath only reaches the npm tarball when both agree on the same source entry.
// Loaded via a runtime path so its build-tooling types stay out of the program.
const tsdownConfig = (await import(
  pathToFileURL(path.join(repoRoot, 'tsdown.config.ts')).href
)) as {
  default: { entry?: Record<string, string>; outputOptions(options: OutputOptions): void };
};
const buildEntries = tsdownConfig.default.entry ?? {};

const supportedSubpaths = ['.', './contracts', './selectors', './plugins'];
const typeOnlySubpaths = new Set(['./plugins']);

function exportTarget(subpath: string): { import: string; types: string } {
  const target = pkg.exports[subpath];
  assert.ok(target, `${subpath} should be exported`);
  return target;
}

// Resolve `./dist/src/<name>.js` back to the tsdown entry key (`<name>`).
function entryKeyForDist(distImportPath: string): string {
  const key = distImportPath.match(/^\.\/dist\/src\/(.+)\.js$/)?.[1];
  assert.ok(key, `Unexpected export target shape: ${distImportPath}`);
  return key;
}

// The repo-relative source file the tsdown build compiles for this subpath.
function sourcePathFor(subpath: string): string {
  const entryKey = entryKeyForDist(exportTarget(subpath).import);
  const entry = buildEntries[entryKey];
  assert.ok(
    entry,
    `exports["${subpath}"] needs a tsdown build entry "${entryKey}" to reach the npm tarball`,
  );
  return path.join(repoRoot, entry);
}

test('package exports only supported public subpaths', () => {
  assert.deepEqual(Object.keys(pkg.exports).sort(), [...supportedSubpaths].sort());
});

test('private chunk names stay short and sort by package across the first base-36 rollover', () => {
  const options: OutputOptions = {};
  tsdownConfig.default.outputOptions(options);
  const nameChunk = options.chunkFileNames;
  assert.ok(nameChunk);

  // The 37th package gets prefix "10", which used to sort inside the "1" group.
  const packages = 37;
  const files = new Map<string, number>();
  for (const part of ['first', 'second']) {
    for (let owner = 0; owner < packages; owner++) {
      const separator = owner % 2 === 0 ? '/' : '\\';
      const id = ['repo', 'packages', String(owner), 'src', part + '.ts'].join(separator);
      const file = nameChunk({ name: 'internal', moduleIds: [id] });
      assert.ok(file.length <= 'c0000.js'.length, `Long private chunk name ${file}`);
      assert.ok(!files.has(file), `Duplicate private chunk ${file}`);
      files.set(file, owner);
    }
  }
  const order = [...files.keys()].sort().map((file) => files.get(file));
  assert.equal(order.filter((owner, index) => owner !== order[index - 1]).length, packages);
});

test('every public subpath is backed by a configured tsdown build entry', () => {
  for (const subpath of supportedSubpaths) {
    const sourcePath = sourcePathFor(subpath);
    assert.ok(
      fs.existsSync(sourcePath),
      `exports["${subpath}"] source ${sourcePath} does not exist`,
    );
  }
});

test('every public subpath ships matching import and types targets', () => {
  for (const subpath of supportedSubpaths) {
    const target = exportTarget(subpath);
    assert.equal(
      target.types,
      target.import.replace(/\.js$/, '.d.ts'),
      `exports["${subpath}"] import and types targets are out of sync`,
    );
  }
});

test('every public subpath resolves to a module that exposes named exports', async () => {
  for (const subpath of supportedSubpaths) {
    if (typeOnlySubpaths.has(subpath)) continue;
    const sourcePath = sourcePathFor(subpath);
    const module = (await import(pathToFileURL(sourcePath).href)) as Record<string, unknown>;
    const namedExports = Object.keys(module).filter((name) => name !== 'default');
    assert.ok(
      namedExports.length > 0,
      `exports["${subpath}"] resolves to a module with no named exports`,
    );
  }
});
