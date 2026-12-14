import assert from 'node:assert/strict';
import path from 'node:path';
import { test, vi } from 'vitest';
import { buildReplayTestReporterSpecs, parseReplayTestReporterSpec } from '../spec.ts';

test('parses built-in reporter shorthand specs', () => {
  assert.deepEqual(parseReplayTestReporterSpec('default'), {
    kind: 'builtin',
    name: 'default',
    raw: 'default',
  });
  assert.deepEqual(parseReplayTestReporterSpec('junit:./report.xml'), {
    kind: 'builtin',
    name: 'junit',
    raw: 'junit:./report.xml',
    outputPath: './report.xml',
  });
});

test('parses custom reporter paths', () => {
  assert.deepEqual(parseReplayTestReporterSpec('./reporter.mjs'), {
    kind: 'custom',
    modulePath: './reporter.mjs',
    raw: './reporter.mjs',
  });
});

test('parses absolute Windows module paths before splitting reporter options', () => {
  const windowsIsAbsolute = path.win32.isAbsolute;
  const absolute = vi.spyOn(path, 'isAbsolute').mockImplementation(windowsIsAbsolute);
  try {
    for (const modulePath of [
      String.raw`C:\work\reporter.mjs`,
      'C:/work/reporter.mjs',
      String.raw`\\server\share\reporter.mjs`,
    ]) {
      assert.deepEqual(parseReplayTestReporterSpec(modulePath), {
        kind: 'custom',
        modulePath,
        raw: modulePath,
      });
    }
    const outputPath = String.raw`C:\work\report.xml`;
    assert.deepEqual(parseReplayTestReporterSpec(`junit:${outputPath}`), {
      kind: 'builtin',
      name: 'junit',
      raw: `junit:${outputPath}`,
      outputPath,
    });
    assert.throws(() => parseReplayTestReporterSpec('C:relative.mjs'), /Unknown test reporter/);
  } finally {
    absolute.mockRestore();
  }
});

test('expands implicit and compatibility reporter defaults', () => {
  assert.deepEqual(buildReplayTestReporterSpecs({}), [
    { kind: 'builtin', name: 'default', raw: 'default' },
  ]);
  assert.deepEqual(buildReplayTestReporterSpecs({ json: true, reportJunit: './report.xml' }), [
    {
      kind: 'builtin',
      name: 'junit',
      raw: 'junit:./report.xml',
      outputPath: './report.xml',
    },
  ]);
});

test('rejects invalid reporter specs', () => {
  assert.throws(() => parseReplayTestReporterSpec('unknown'), /Unknown test reporter/);
});
