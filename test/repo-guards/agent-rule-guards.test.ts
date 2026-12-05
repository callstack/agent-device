import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseSync } from 'oxc-parser';
import { test } from 'vitest';
import config from '../../vitest.config.ts';

// Mechanical halves of the agent rules in docs/agents/code-ownership.md and test-authoring.md.

const repoRoot = process.cwd();

function tracked(...pathspecs: string[]): string[] {
  return execFileSync('git', ['ls-files', '-z', '--', ...pathspecs], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
}

function read(file: string): string {
  return fs.readFileSync(path.join(repoRoot, file), 'utf8');
}

function exportTargets(manifestPath: string): string[] {
  const dir = path.dirname(manifestPath);
  const targets = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') targets.add(path.posix.normalize(path.posix.join(dir, value)));
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk((JSON.parse(read(manifestPath)) as { exports?: unknown }).exports);
  return [...targets];
}

test('an index.ts that only re-exports is a package export target', () => {
  const targets = new Set(tracked('package.json', 'packages/*/package.json').flatMap(exportTargets));
  const barrels = tracked('src/**/index.ts', 'packages/*/src/**/index.ts').filter((file) => {
    if (/(^|\/)(__tests__|test-utils)\//.test(file)) return false;
    const body = parseSync(file, read(file)).program.body as { type: string; source?: unknown }[];
    return (
      body.length > 0 &&
      body.every(
        (node) =>
          node.type === 'ExportAllDeclaration' ||
          (node.type === 'ExportNamedDeclaration' && node.source),
      )
    );
  });
  assert.ok(barrels.length > 0, 'the barrel scan found no re-export-only index.ts');
  const internal = barrels.filter((file) => !targets.has(file));
  assert.deepEqual(
    internal,
    [],
    'Barrels belong only at package boundaries; import the owning module instead of adding an index.ts that only re-exports',
  );
});

type VitestOptions = Record<string, unknown>;
const FORBIDDEN_VITEST_KEYS = ['retry', 'pool', 'poolOptions'] as const;

test('no Vitest project retries, disables isolation, or switches the pool', () => {
  const root = config.test as VitestOptions & { projects: { test: VitestOptions }[] };
  assert.ok(root.projects.length > 0, 'vitest.config.ts declares no projects');
  for (const options of [root, ...root.projects.map((project) => project.test)]) {
    for (const key of FORBIDDEN_VITEST_KEYS) {
      assert.equal(options[key], undefined, `${String(options.name ?? 'root')} sets ${key}`);
    }
    assert.notEqual(options.isolate, false, `${String(options.name ?? 'root')} disables isolation`);
  }
  assert.doesNotMatch(
    read('vitest.mutation.config.ts'),
    /\b(?:retry|pool|poolOptions)\s*:|\bisolate\s*:\s*false/,
  );
});

test('no script, workflow, or test file passes a Vitest retry, pool, or isolation override', () => {
  const flags = /--(?:no-isolate|isolate=false|pool(?:[= ])|retry(?:[= ]))/;
  const retryOption = /\bretry\s*:\s*[1-9]|vi\.setConfig\(\s*\{[^}]*\bretry\b/;
  const flagged: string[] = [];
  const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;
  for (const [name, command] of Object.entries(scripts)) {
    if (/\bvitest\b/.test(command) && flags.test(command)) flagged.push(`package.json#${name}`);
  }
  for (const file of tracked('.github/**/*.yml')) {
    if (/\bvitest\b/.test(read(file)) && flags.test(read(file))) flagged.push(file);
  }
  for (const file of tracked('*.test.ts', '**/*.test.ts')) {
    if (file.endsWith('agent-rule-guards.test.ts')) continue;
    if (retryOption.test(read(file))) flagged.push(file);
  }
  assert.deepEqual(flagged, [], 'Fix the failing test instead of retrying it or weakening Vitest');
});
