import fs from 'node:fs';
import path from 'node:path';
import type {
  ReplayScriptSourceBundle,
  ReplaySuiteResult,
  ReplaySuiteTestResult,
} from '@agent-device/contracts/replay';
import { readFileIdentity } from '@agent-device/host-kit/file';
import { expandUserHomePath } from '@agent-device/host-kit/path-resolution';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
import { escapeXmlTextAndAttribute } from '@agent-device/xml';
import type { ReplayTestReporter } from './types.ts';
import {
  appendOptionalLine,
  appendReplayErrorDetails,
  appendReplayErrorMetadata,
  appendReplayTestShardMetadata,
  formatJUnitSeconds,
  formatReplayTestShardSuffix,
  getReplayTestExitCode,
  isFlakyReplayTestResult,
  replayArtifactsLine,
  replayTestCaseName,
  replayTestWarningLines,
  type FailedReplayTestResult,
} from './format.ts';

type JunitOutput = { path: string; sourcePaths: string[] };
const junitOutputs = new WeakMap<ReplayTestReporter, JunitOutput>();

export function createJunitReplayTestReporter(reportPath: string | undefined): ReplayTestReporter {
  const output: JunitOutput = { path: readJunitReportPath(reportPath), sourcePaths: [] };
  const reporter: ReplayTestReporter = {
    name: 'junit',
    onSuiteEnd: (suite) => writeReplayJunitReport(output, suite),
    getExitCode: getReplayTestExitCode,
  };
  junitOutputs.set(reporter, output);
  return reporter;
}

export function protectJunitSources(
  reporters: ReplayTestReporter[],
  sources: readonly ReplayScriptSourceBundle[],
): void {
  for (const reporter of reporters) {
    const output = junitOutputs.get(reporter);
    if (!output) continue;
    output.sourcePaths = sources.flatMap((source) => Object.keys(source.files));
    try {
      assertSeparateJunitOutput(output);
    } catch (error) {
      throw junitReportError(output.path, error);
    }
  }
}

function assertSeparateJunitOutput(output: JunitOutput): void {
  const identity = readFileIdentity(output.path);
  if (
    identity !== undefined &&
    output.sourcePaths.some((file) => readFileIdentity(file) === identity)
  ) {
    throw new AppError('INVALID_ARGS', 'A JUnit report cannot overwrite a test script.', {
      hint: 'Choose a different output file for --report-junit or --reporter junit:<path>.',
    });
  }
}

function readJunitReportPath(reportPath: string | undefined): string {
  if (reportPath && reportPath.trim().length > 0) return expandUserHomePath(reportPath);
  throw new AppError(
    'INVALID_ARGS',
    'The junit test reporter requires an output path. Use --reporter junit:<path>.',
  );
}

function writeReplayJunitReport(output: JunitOutput, suite: ReplaySuiteResult): void {
  const reportPath = output.path;
  try {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    const xml = buildReplayJunitXml(suite);
    assertSeparateJunitOutput(output);
    fs.writeFileSync(reportPath, xml, 'utf8');
  } catch (error) {
    throw junitReportError(reportPath, error);
  }
}

function junitReportError(reportPath: string, error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError(
    'COMMAND_FAILED',
    `Failed to write JUnit report to ${reportPath}: ${errorMessage(error)}`,
  );
}

function buildReplayJunitXml(suite: ReplaySuiteResult): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites>`,
    `  <testsuite name="agent-device replay suite" tests="${suite.tests.length}" failures="${suite.failed}" skipped="${suite.skipped}" time="${formatJUnitSeconds(suite.durationMs)}">`,
  ];

  for (const test of suite.tests) {
    lines.push(...renderJUnitTestCase(test));
  }

  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}

function renderJUnitTestCase(test: ReplaySuiteTestResult): string[] {
  const name = escapeJunitXml(replayTestCaseName(test));
  const className = escapeJunitXml(
    `${path.dirname(test.file) === '.' ? test.file : path.dirname(test.file)}${formatReplayTestShardSuffix(test)}`,
  );
  const file = escapeJunitXml(test.file);
  const time = formatJUnitSeconds(test.durationMs);
  const lines = [
    `    <testcase classname="${className}" name="${name}" file="${file}" time="${time}">`,
  ];

  if (test.status === 'failed') {
    lines.push(
      `      <failure message="${escapeJunitXml(test.error.message)}">${escapeJunitXml(buildFailureDetails(test))}</failure>`,
    );
  } else if (test.status === 'skipped') {
    lines.push(`      <skipped message="${escapeJunitXml(test.message)}" />`);
  }

  const systemOut = buildSystemOut(test);
  if (systemOut) {
    lines.push(`      <system-out>${escapeJunitXml(systemOut)}</system-out>`);
  }

  lines.push('    </testcase>');
  return lines;
}

function escapeJunitXml(value: string): string {
  // XML 1.0 cannot represent these characters, even as numeric character references.
  const representable = value.replaceAll(
    /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,
    '\uFFFD',
  );
  // Character references preserve whitespace through XML attribute and line-end normalization.
  return escapeXmlTextAndAttribute(representable)
    .replaceAll('\t', '&#9;')
    .replaceAll('\n', '&#10;')
    .replaceAll('\r', '&#13;');
}

function buildFailureDetails(test: FailedReplayTestResult): string {
  const lines = [test.error.message];
  appendReplayErrorMetadata(lines, test.error, { includeDetails: false });
  appendOptionalLine(lines, replayArtifactsLine(test, 'artifactsDir'));
  appendReplayErrorDetails(lines, test.error, 2);
  return lines.join('\n');
}

function buildSystemOut(test: ReplaySuiteTestResult): string {
  const lines = [`status: ${test.status}`, `durationMs: ${test.durationMs}`];
  appendReplaySystemOutMetadata(lines, test);
  return lines.join('\n');
}

function appendReplaySystemOutMetadata(lines: string[], test: ReplaySuiteTestResult): void {
  appendOptionalLine(lines, 'attempts' in test ? `attempts: ${test.attempts}` : undefined);
  appendOptionalLine(lines, 'session' in test ? `session: ${test.session}` : undefined);
  appendOptionalLine(lines, 'replayed' in test ? `replayed: ${test.replayed}` : undefined);
  appendOptionalLine(lines, 'healed' in test ? `healed: ${test.healed}` : undefined);
  for (const warning of replayTestWarningLines(test)) {
    lines.push(warning);
  }
  appendOptionalLine(lines, replayArtifactsLine(test, 'artifactsDir'));
  appendReplayTestShardMetadata(lines, test);
  if (test.status === 'failed') {
    appendReplayFailureSystemOut(lines, test);
  }
  appendOptionalLine(lines, isFlakyReplayTestResult(test) ? 'flaky: true' : undefined);
}

function appendReplayFailureSystemOut(lines: string[], test: FailedReplayTestResult): void {
  lines.push(`errorCode: ${test.error.code}`);
  appendReplayErrorMetadata(lines, test.error, { includeMessage: true });
}
