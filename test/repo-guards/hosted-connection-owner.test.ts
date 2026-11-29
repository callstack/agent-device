import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

// ADR 0040 ratchet for the hosted connection generation: only its owner publishes a committed
// record or mints the ready-target brand. Any other module must go through the owner.

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OWNER = 'src/cli/connection/hosted-readiness.ts';
const SOURCE_ROOT = path.join(REPO_ROOT, 'src');
const COMMITTED_WRITE = /\bphase\s*:\s*['"]committed['"]/;
const READY_TARGET_CONSTRUCTION = /\bnew\s+ReadyTarget\b/;

function productionSources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : productionSources(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [full] : [];
  });
}

test('only the hosted connection owner writes a committed record or mints a ready target', () => {
  const offenders = productionSources(SOURCE_ROOT)
    .map((file) => path.relative(REPO_ROOT, file).split(path.sep).join('/'))
    .filter((file) => file !== OWNER)
    .filter((file) => {
      const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
      return COMMITTED_WRITE.test(source) || READY_TARGET_CONSTRUCTION.test(source);
    });
  assert.deepEqual(offenders, []);
});

test('the owner still holds both writes, so the ratchet guards a live rule', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, OWNER), 'utf8');
  assert.match(source, COMMITTED_WRITE);
  assert.match(source, READY_TARGET_CONSTRUCTION);
});
