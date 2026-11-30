import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { test } from 'vitest';

const SOURCE_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../packages/maestro/src',
);
const REGEX_OWNER = path.join(SOURCE_ROOT, 'internal/selector-regex.ts');

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__' || entry.name === 'test-utils') return [];
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(entryPath);
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) return [];
    return [entryPath];
  });
}

function regexBypassViolations(source: string, filePath: string): string[] {
  const parsed = parseSync(filePath, source);
  assert.deepEqual(parsed.errors, []);
  const violations: string[] = [];
  type Node = {
    type?: string;
    name?: string;
    value?: unknown;
    regex?: unknown;
    start?: number;
    callee?: Node;
    property?: Node;
    arguments?: Node[];
    [key: string]: unknown;
  };
  function calledName(callee: Node | undefined): unknown {
    if (callee?.type === 'Identifier') return callee.name;
    if (callee?.type === 'MemberExpression') return callee.property?.name ?? callee.property?.value;
    return undefined;
  }
  function isRegexBypass(node: Node): boolean {
    if (node.type !== 'NewExpression' && node.type !== 'CallExpression') return false;
    const name = calledName(node.callee);
    if (name === 'RegExp') return true;
    return (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      (name === 'match' || name === 'matchAll' || name === 'search') &&
      node.arguments?.[0]?.regex === undefined
    );
  }
  function visit(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const node = value as Node;
    if (isRegexBypass(node)) {
      const line = source.slice(0, node.start).split('\n').length;
      violations.push(`${path.relative(SOURCE_ROOT, filePath)}:${line}`);
    }
    for (const child of Object.values(node)) visit(child);
  }
  visit(parsed.program);
  return violations;
}

test('Maestro regex construction stays behind the bounded selector owner', () => {
  const files = sourceFiles(SOURCE_ROOT).filter((file) => file !== REGEX_OWNER);
  assert.ok(files.length > 0, 'guard must scan Maestro production files');
  assert.deepEqual(
    files.flatMap((file) => regexBypassViolations(fs.readFileSync(file, 'utf8'), file)),
    [],
    'Route authored selector patterns through internal/selector-regex.ts.',
  );
});

test('Maestro regex guard catches direct and implicit construction', () => {
  const source = [
    'new RegExp(query)',
    'RegExp(query)',
    'value.match(query)',
    'value.matchAll(query)',
    'value.search(query)',
    "value['match'](query)",
  ].join(';');
  assert.equal(regexBypassViolations(source, 'fixture.ts').length, 6);
  assert.deepEqual(regexBypassViolations('value.matchAll(/fixed/g)', 'fixture.ts'), []);
});
