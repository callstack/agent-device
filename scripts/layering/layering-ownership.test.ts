import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { selectChecks } from '../check-affected/model.ts';
import { parseImports } from './model.ts';

const root = path.resolve(import.meta.dirname, '../..');
const directory = 'scripts/layering/';

function localImports(file: string) {
  return parseImports(fs.readFileSync(path.join(root, file), 'utf8'))
    .filter(({ spec }) => spec.startsWith('.'))
    .map(({ spec }) => path.posix.join(path.posix.dirname(file), spec));
}

function layeringClosure(modules: string[]) {
  const reached = new Set(modules.filter((file) => file.endsWith('.test.ts')));
  reached.add(directory + 'check.ts');
  reached.add(directory + 'session-store-reads.ts');
  for (const file of reached) {
    for (const dependency of localImports(file)) {
      if (dependency.startsWith(directory) && dependency.endsWith('.ts')) reached.add(dependency);
    }
  }
  return reached;
}

test('narrowly selected layering modules run in the layering gate and stay private', () => {
  const modules = execFileSync('git', ['ls-files', '-z', '--', ':(glob)scripts/layering/*.ts'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const owned = new Set(
    modules.filter((file) =>
      selectChecks({ changedFiles: [file] }).reasons.some(
        (reason) => reason.rule === 'tooling:layering',
      ),
    ),
  );
  assert.ok(owned.size > 0);
  const reached = layeringClosure(modules);
  for (const file of owned) assert.ok(reached.has(file), file + ' is outside check:layering');

  const consumers = execFileSync(
    'git',
    ['grep', '-lzF', 'layering/', '--', '*.ts', '*.mts', '*.js', '*.mjs', ':!scripts/layering/**'],
    { cwd: root, encoding: 'utf8' },
  );
  for (const file of consumers.split('\0').filter(Boolean)) {
    for (const dependency of localImports(file)) {
      assert.ok(!owned.has(dependency), file + ' shares ' + dependency + ', select the full plan');
    }
  }
});
