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
    id?: Node;
    init?: Node;
    left?: Node;
    object?: Node;
    property?: Node;
    arguments?: Node[];
    body?: Node[];
    declarations?: Node[];
    params?: Node[];
    [key: string]: unknown;
  };
  type Scope = { parent?: Scope; bindings: Map<string, boolean> };
  function calledName(callee: Node | undefined): unknown {
    if (callee?.type === 'Identifier') return callee.name;
    if (callee?.type === 'MemberExpression') return callee.property?.name ?? callee.property?.value;
    return undefined;
  }
  function binding(scope: Scope, name: string): boolean | undefined {
    for (let current: Scope | undefined = scope; current; current = current.parent) {
      if (current.bindings.has(name)) return current.bindings.get(name);
    }
    return undefined;
  }
  function isRegexReference(node: Node | undefined, scope: Scope): boolean {
    if (node?.type !== 'Identifier' || !node.name) return false;
    return binding(scope, node.name) ?? node.name === 'RegExp';
  }
  function bindPattern(node: Node | undefined, scope: Scope): void {
    if (!node) return;
    if (node.type === 'Identifier' && node.name) {
      scope.bindings.set(node.name, false);
      return;
    }
    if (node.type === 'Property') {
      bindPattern(node.value as Node, scope);
      return;
    }
    if (node.type === 'RestElement') {
      bindPattern(node.argument as Node, scope);
      return;
    }
    if (node.type === 'AssignmentPattern') {
      bindPattern(node.left as Node, scope);
      return;
    }
    if (node.type === 'ObjectPattern' || node.type === 'ArrayPattern') {
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) for (const item of child) bindPattern(item, scope);
      }
    }
  }
  function blockScope(node: Node, parent: Scope): Scope {
    const scope: Scope = { parent, bindings: new Map() };
    for (const statement of node.body ?? []) {
      if (statement.type === 'VariableDeclaration') {
        for (const declaration of statement.declarations ?? []) bindPattern(declaration.id, scope);
      } else if (
        statement.type === 'FunctionDeclaration' ||
        statement.type === 'ClassDeclaration'
      ) {
        bindPattern(statement.id, scope);
      }
    }
    for (const statement of node.body ?? []) {
      if (statement.type !== 'VariableDeclaration') continue;
      for (const declaration of statement.declarations ?? []) {
        if (declaration.id?.type === 'Identifier' && isRegexReference(declaration.init, scope)) {
          scope.bindings.set(declaration.id.name!, true);
        }
      }
    }
    return scope;
  }
  function isRegexBypass(node: Node, scope: Scope): boolean {
    if (node.type !== 'NewExpression' && node.type !== 'CallExpression') return false;
    const name = calledName(node.callee);
    if (isRegexReference(node.callee, scope)) return true;
    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      (name === 'call' || name === 'apply') &&
      isRegexReference(node.callee.object, scope)
    )
      return true;
    if (
      node.type === 'CallExpression' &&
      name === 'construct' &&
      node.callee?.object?.name === 'Reflect' &&
      binding(scope, 'Reflect') === undefined &&
      isRegexReference(node.arguments?.[0], scope)
    )
      return true;
    return (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      (name === 'match' || name === 'matchAll' || name === 'search') &&
      node.arguments?.[0]?.regex === undefined
    );
  }
  function visit(value: unknown, scope: Scope): void {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, scope);
      return;
    }
    const node = value as Node;
    let local = scope;
    if (node.type === 'Program' || node.type === 'BlockStatement') {
      local = blockScope(node, scope);
    } else if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      local = { parent: scope, bindings: new Map() };
      bindPattern(node.id, local);
      for (const parameter of node.params ?? []) bindPattern(parameter, local);
    } else if (node.type === 'CatchClause') {
      local = { parent: scope, bindings: new Map() };
      bindPattern(node.param as Node, local);
    } else if (
      node.type === 'ForStatement' ||
      node.type === 'ForOfStatement' ||
      node.type === 'ForInStatement'
    ) {
      local = { parent: scope, bindings: new Map() };
      const declaration = node.type === 'ForStatement' ? node.init : node.left;
      if (declaration?.type === 'VariableDeclaration') {
        for (const item of declaration.declarations ?? []) bindPattern(item.id, local);
      }
    }
    if (isRegexBypass(node, local)) {
      const line = source.slice(0, node.start).split('\n').length;
      violations.push(`${path.relative(SOURCE_ROOT, filePath)}:${line}`);
    }
    for (const child of Object.values(node)) visit(child, local);
  }
  visit(parsed.program, { bindings: new Map() });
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
    'const R = RegExp; new R(query)',
    'Reflect.construct(RegExp, [query])',
    'RegExp.call(null, query)',
    'RegExp.apply(null, [query])',
  ].join(';');
  assert.equal(regexBypassViolations(source, 'fixture.ts').length, 10);
  assert.deepEqual(regexBypassViolations('value.matchAll(/fixed/g)', 'fixture.ts'), []);
  assert.deepEqual(
    regexBypassViolations('const R = RegExp; function use(R) { new R(query) }', 'fixture.ts'),
    [],
  );
  assert.deepEqual(
    regexBypassViolations(
      'function use() { const RegExp = make(); new RegExp(query) }',
      'fixture.ts',
    ),
    [],
  );
  assert.deepEqual(
    regexBypassViolations('const R = RegExp; for (const R of values) new R(query)', 'fixture.ts'),
    [],
  );
});
