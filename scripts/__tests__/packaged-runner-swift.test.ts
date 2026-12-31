import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { stripRunnerUnitTestBlocks } from '../package-apple-runner-source.mjs';
import { RUNNER_SHARED_SOURCES } from '@agent-device/apple-runner';
import {
  runnerSourceFilesUnder,
  parityFailures,
  runnerSourceFailures,
} from '../lib/packaged-runner-source.ts';

function swift(...lines: string[]): string {
  return `${lines.join('\n')}\n`;
}

const source = swift(
  '// a design note',
  'extension RunnerTests {',
  '  /// What this does.',
  '  func helper() -> Int { 1 }',
  '}',
);

test('a packaged file that emptied its comment lines reports no failure', () => {
  const packaged = swift('', 'extension RunnerTests {', '', '  func helper() -> Int { 1 }', '}');

  assert.deepEqual(parityFailures('Fixture.swift', source, packaged), []);
});

test('a deleted comment line is named as a line-count failure', () => {
  const packaged = swift('extension RunnerTests {', '  func helper() -> Int { 1 }', '}');

  const failures = parityFailures('Fixture.swift', source, packaged);
  assert.equal(failures.length, 1);
  assert.match(failures[0] ?? '', /Fixture\.swift: packaged source has 4 lines, checkout has 6\./);
  assert.match(failures[0] ?? '', /empty a removed line, not delete it/);
});

// The line count alone cannot see a rewrite that moves a declaration and pads elsewhere, which is
// the failure an `xcodebuild` line number would land on.
test('a declaration that moved while the line count held is named with its line', () => {
  const packaged = swift('', 'extension RunnerTests {', '  func helper() -> Int { 1 }', '', '}');

  const failures = parityFailures('Fixture.swift', source, packaged);
  assert.equal(failures.length, 1);
  assert.match(failures[0] ?? '', /Fixture\.swift:3: packaged Swift/);
});

test('missing class and method declarations are reported at their one-based checkout lines', () => {
  const lines = [
    'import XCTest',
    'final class RunnerTests: XCTestCase {',
    '  func testCommand() {}',
    '}',
  ];
  for (const index of [1, 2]) {
    const packaged = [...lines];
    packaged[index] = '';
    const failures = parityFailures('Tests.swift', swift(...lines), swift(...packaged));
    assert.ok(failures[0]?.startsWith('Tests.swift:' + (index + 1) + ':'));
  }
});

test('packaged Swift drops comments but keeps comment markers in literals', () => {
  const url = 'let url = "https://example.com"\n';
  assert.deepEqual(parityFailures('URL.swift', url, url), []);
  assert.match(
    parityFailures('Fixture.swift', source, source)[0] ?? '',
    /Fixture\.swift:1: .*comments/,
  );
});

test('packaged Objective-C must blank standalone comment lines and keep line endings', () => {
  const checkout = '  // helper\r\nint helper(void);\r\n';
  assert.deepEqual(parityFailures('Helper.h', checkout, '\r\nint helper(void);\r\n'), []);
  assert.match(
    parityFailures('Helper.m', checkout, checkout)[0] ?? '',
    /Helper\.m:1: .*must blank/,
  );
  assert.match(
    parityFailures('Helper.h', checkout, '\nint helper(void);\r\n')[0] ?? '',
    /line ending/,
  );
  assert.deepEqual(parityFailures('Helper.h', '\t/// docs', ''), []);
  assert.match(
    parityFailures('Helper.m', checkout, 'int helper(void);\r\n')[0] ?? '',
    /has 2 lines/,
  );
  assert.match(parityFailures('Helper.h', checkout, '\r\n\r\n')[0] ?? '', /Helper\.h:2/);
});

test('packaged Objective-C keeps inline comments and files that cannot be stripped safely', () => {
  for (const prefix of [
    '// SPDX-License-Identifier: MIT\n',
    '//! notice\n',
    '/* block */\n',
    '#define VALUE \\\n',
    '#define VALUE ??/\n',
    'NSString *url = @"https://host"; ',
  ]) {
    const original = prefix + '// retained\n';
    assert.deepEqual(parityFailures('Bridge.m', original, original), []);
    assert.match(parityFailures('Bridge.m', original, prefix + '\n')[0] ?? '', /protected/);
  }
});

test('the package must contain every production runner source, excluding test fixtures', () => {
  const root = mkdtempForTestSync('runner-source-parity-');
  const checkout = path.join(root, 'apple/runner');
  fs.mkdirSync(path.join(checkout, 'UnitTests'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'UnitTests/Fixture.m'), '');
  fs.writeFileSync(path.join(checkout, 'Bridge.h'), '// docs\n');
  const file = { path: 'dist/apple/runner/Bridge.h', contents: '\n' };
  assert.deepEqual(runnerSourceFailures(root, [file]), []);
  assert.match(runnerSourceFailures(root, [])[0] ?? '', /Bridge\.h: missing/);
  const extra = { path: 'dist/apple/runner/Obsolete.m', contents: '' };
  assert.match(runnerSourceFailures(root, [file, extra])[0] ?? '', /Obsolete\.m: no production/);
});

test('a Swift block comment cannot masquerade as the following declaration', () => {
  const checkout = swift('/* class Decoy */ struct Example {}');
  assert.deepEqual(parityFailures('Example.swift', checkout, swift('  struct Example {}')), []);
});

test('Swift statements survive comment and unit-test removal on their original lines', () => {
  const checkout = swift(
    'func helper() -> Int {',
    '  #if AGENT_DEVICE_RUNNER_UNIT_TESTS',
    '  verify()',
    '  #endif',
    '  return 42 // the answer',
    '}',
  );
  const packaged = (line: string) => swift('func helper() -> Int {', '', '', '', line, '}');
  assert.deepEqual(parityFailures('Example.swift', checkout, packaged('  return 42')), []);
  for (const edited of ['', '  return 7']) {
    assert.match(
      parityFailures('Example.swift', checkout, packaged(edited))[0] ?? '',
      /Example\.swift:5/,
    );
  }
});

test('runner test blocks cannot hide a production branch', () => {
  const start = '#if AGENT_DEVICE_RUNNER_UNIT_TESTS';
  for (const alternate of ['#else', '#elseif os(iOS)']) {
    const mixed = swift(start, 'fake.start()', alternate, 'real.start()', '#endif');
    assert.throws(() => stripRunnerUnitTestBlocks(mixed, 'App.swift'), /App\.swift:3/);
  }
  const tests = swift(start, '#if os(iOS)', 'a()', '#else', 'b()', '#endif', '#endif');
  assert.equal(stripRunnerUnitTestBlocks(tests).contents, '\n'.repeat(7));
});

test('simulator headers imported by the runner are in the local fingerprint', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const runner = path.join(repoRoot, 'apple/runner');
  const input = path.join(repoRoot, 'apple/simulator-input');
  const headers = new Set(fs.readdirSync(input).filter((name) => name.endsWith('.h')));
  const shared = RUNNER_SHARED_SOURCES['simulator-input'];
  const sources = [
    ...runnerSourceFilesUnder(runner, true)
      .filter((file) => /\.[hm]$/.test(file))
      .map((file) => path.join(runner, file)),
    ...shared.map((file) => path.join(input, file)),
  ];
  const imported = new Set<string>();
  for (const filePath of sources) {
    const imports = fs
      .readFileSync(filePath, 'utf8')
      .matchAll(/^\s*#\s*(?:import|include)\s*["<]([^">]+)[">]/gm);
    for (const [, file] of imports) {
      if (file && headers.has(file)) imported.add(file);
    }
  }
  assert.deepEqual(imported, new Set(shared));
});
