import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  declarationsByLine,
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
  assert.match(failures[0] ?? '', /Fixture\.swift:3: packaged `func helper`/);
  assert.match(failures[0] ?? '', /is `\(blank\)` at the same line of the checkout/);
});

test('declarations are keyed by their one-based line', () => {
  assert.deepEqual(
    [
      ...declarationsByLine(
        swift('import XCTest', 'final class RunnerTests: XCTestCase {', '  func testCommand() {}'),
      ),
    ],
    [
      [2, 'class RunnerTests'],
      [3, 'func testCommand'],
    ],
  );
});

test('packaged Swift drops comments but keeps comment markers in literals', () => {
  const url = 'let url = "https://example.com"\n';
  assert.deepEqual(parityFailures('URL.swift', url, url), []);
  assert.match(parityFailures('Fixture.swift', source, source)[0] ?? '', /still contains comments/);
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
