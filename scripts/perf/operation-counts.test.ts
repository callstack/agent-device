import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  EXEC_COMMAND_PHASE,
  runCmdBackground,
  runCmdDetachedMonitored,
  runCmdSync,
} from '@agent-device/host-kit/command';
import { withDiagnosticsScope } from '@agent-device/host-kit/diagnostics';
import { RETRY_PHASE } from '@agent-device/host-kit/retry';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { test } from 'vitest';
import { buildMeasurement } from './measurement.ts';
import {
  compareOperationCounts,
  operationCountWarnings,
  renderOperationCounts,
  type CountRow,
} from './operation-counts.ts';
import { OPERATION_COUNTERS, profileRequestLog, type OperationCounter } from './profile.ts';
import { summaryFixture } from './summary.fixtures.ts';
import type { MeasuredOrigin, PerfSummary, Platform, Sample } from './types.ts';

const STEP = 'heavy-feed/snapshot';

const event = (phase: string, data: Record<string, unknown> = {}, level = 'info') =>
  JSON.stringify({ level, phase, durationMs: 5, data });

const requestLog = (...events: string[]) => [event('request_start'), ...events].join('\n');

/** The full lifecycle of one host command; only `settled` counts. */
const spawn = (command: string) =>
  ['spawn_start', 'spawn', 'exit', 'close', 'settled'].map((stage) =>
    event(EXEC_COMMAND_PHASE, { command, event: stage }, 'debug'),
  );
const send = (command: string, level = 'info') =>
  event('ios_runner_command_send', { command }, level);
const preflight = () => event('ios_runner_readiness_preflight', { command: 'tap' });
const skippedPreflight = () =>
  event('ios_runner_readiness_preflight_skipped', { command: 'tap' }, 'debug');

type Request = string | 'unprofiled' | { failed: string };

function sample(request: Request, round: number): Sample {
  const base = { round, wallClockMs: 1, daemonMs: 1 };
  if (request === 'unprofiled') return { ...base, ok: true };
  if (typeof request === 'string')
    return { ...base, ok: true, profile: profileRequestLog(request) };
  return { ...base, ok: false, profile: profileRequestLog(request.failed) };
}

function run(
  requests: Request[],
  options: { platform?: Platform; origin?: MeasuredOrigin } = {},
): { summary: PerfSummary; label: string } {
  const summary = summaryFixture([], options);
  summary.measurements = [
    buildMeasurement({
      id: STEP,
      scenario: 'heavy-feed',
      label: STEP,
      command: 'snapshot',
      args: [],
      platform: summary.platform,
      execMode: 'standalone',
      samples: requests.map(sample),
      warmupDropped: 0,
    }),
  ];
  return { summary, label: 'run' };
}

const three = (request: Request) => [request, request, request];

function compare(target: Request[], ...baseline: Request[][]) {
  return compareOperationCounts(
    run(target),
    baseline.map((requests) => run(requests)),
  );
}

function row(comparison: ReturnType<typeof compare>, counter: OperationCounter['id']): CountRow {
  assert.ok(comparison.compared);
  return comparison.rows.find((r) => r.counter.id === counter)!;
}

function medianOf(count: CountRow['target']): number {
  assert.equal(count.coverage, 'covered');
  return count.coverage === 'covered' ? count.median : Number.NaN;
}

test('reports a request that spawns and reads twice where the baseline did so once', () => {
  const once = requestLog(...spawn('adb'), send('snapshot'));
  const twice = requestLog(...spawn('adb'), ...spawn('adb'), send('snapshot'), send('snapshot'));
  const comparison = compare(three(twice), three(once), three(once));
  for (const counter of ['spawns', 'runner-sends'] as const) {
    const result = row(comparison, counter);
    assert.equal(medianOf(result.target), 2);
    assert.deepEqual(result.baseline, { median: 1, min: 1, max: 1 });
    assert.equal(result.change, 'more');
  }
  assert.deepEqual(operationCountWarnings(comparison), [
    `${STEP}: 2 process spawns per request vs 1 (1–1) baseline`,
    `${STEP}: 2 runner command sends per request vs 1 (1–1) baseline`,
  ]);
  assert.match(renderOperationCounts(comparison), /\| more \| `heavy-feed\/snapshot` \|/);
});

test('counts preflights apart from sends and ignores skipped preflights', () => {
  const one = requestLog(preflight(), skippedPreflight(), send('tap'));
  const two = requestLog(preflight(), preflight(), send('tap'));
  const comparison = compare(three(two), three(one));
  assert.equal(row(comparison, 'runner-preflights').change, 'more');
  assert.equal(medianOf(row(comparison, 'runner-preflights').target), 2);
  assert.equal(row(comparison, 'runner-preflights').baseline?.median, 1);
  assert.equal(row(comparison, 'runner-sends').change, 'unchanged');
  assert.equal(medianOf(row(comparison, 'runner-sends').target), 1);
});

test('counts a resent command, but not connect retries inside one send', () => {
  const connectRetries = requestLog(
    event(RETRY_PHASE, { phase: 'ios_runner_connect', event: 'attempt_failed' }, 'warn'),
    event(RETRY_PHASE, { phase: 'ios_runner_connect', event: 'attempt_failed' }, 'warn'),
    send('snapshot'),
  );
  const resent = requestLog(send('snapshot', 'error'), send('snapshot'));
  const baseline = three(requestLog(send('snapshot')));
  assert.equal(row(compare(three(connectRetries), baseline), 'runner-sends').change, 'unchanged');
  const result = row(compare(three(resent), baseline), 'runner-sends');
  assert.equal(medianOf(result.target), 2);
  assert.equal(result.change, 'more');
});

test('counts `detached: true` spawns, but not synchronous or `runCmdDetached` ones', async () => {
  const logPath = path.join(mkdtempForTestSync('perf-spawn-scope-'), 'request.ndjson');
  const quit = ['-e', ''];
  await withDiagnosticsScope({ debug: true, logPath }, async () => {
    await runCmdBackground(process.execPath, quit).wait;
    await runCmdBackground(process.execPath, quit, { detached: true }).wait;
    runCmdSync(process.execPath, quit);
    await runCmdDetachedMonitored(process.execPath, quit).exited;
  });
  const profile = profileRequestLog(fs.readFileSync(logPath, 'utf8'));
  const spawns = OPERATION_COUNTERS.find((counter) => counter.id === 'spawns')!;
  assert.equal(spawns.count(profile), 2);
});

test('reports a genuine zero as a covered count', () => {
  const quiet = requestLog();
  const spawning = requestLog(...spawn('xcrun'));
  const result = row(compare(three(quiet), three(spawning)), 'spawns');
  assert.equal(medianOf(result.target), 0);
  assert.equal(result.change, 'fewer');
  assert.equal(row(compare(three(quiet), three(quiet)), 'spawns').change, 'unchanged');
});

test('never reads a missing or empty profile as zero', () => {
  const spawning = requestLog(...spawn('xcrun'));
  for (const unreadable of ['unprofiled', ''] as const) {
    const comparison = compare(three(unreadable), three(spawning));
    const result = row(comparison, 'spawns');
    assert.deepEqual(result.target, { coverage: 'missing-profile' });
    assert.equal(result.change, null);
    assert.deepEqual(operationCountWarnings(comparison), []);
    assert.match(renderOperationCounts(comparison), /not a zero\): `heavy-feed\/snapshot`/);
  }
  const unprofiledBaseline = row(compare(three(spawning), three('unprofiled')), 'spawns');
  assert.equal(unprofiledBaseline.baseline, null);
  assert.equal(unprofiledBaseline.coveredNights, 0);
  assert.equal(unprofiledBaseline.nights, 1);
  assert.equal(unprofiledBaseline.change, null);
});

test('counts only successful samples that have a profile', () => {
  const once = requestLog(...spawn('xcrun'));
  const failedWithMany = { failed: requestLog(...spawn('a'), ...spawn('b'), ...spawn('c')) };
  const comparison = compare([once, 'unprofiled', failedWithMany, failedWithMany], three(once));
  const result = row(comparison, 'spawns');
  assert.deepEqual(result.target, { coverage: 'covered', median: 1, profiled: 1, successful: 2 });
  assert.equal(result.change, 'unchanged');
  assert.match(renderOperationCounts(comparison), /1 \(1\/2 profiled\)/);
  assert.deepEqual(row(compare([failedWithMany], three(once)), 'spawns').target, {
    coverage: 'no-successful-sample',
  });
});

test('reports a change only outside the range of the baseline nights', () => {
  const count = (n: number) => requestLog(...Array.from({ length: n }, () => spawn('adb')).flat());
  const nights = [three(count(2)), three(count(4)), three(count(3))];
  assert.equal(row(compare(three(count(4)), ...nights), 'spawns').change, 'unchanged');
  assert.equal(row(compare(three(count(5)), ...nights), 'spawns').change, 'more');
  assert.equal(row(compare(three(count(1)), ...nights), 'spawns').change, 'fewer');
});

test('labels the runner counts of an Android run as not instrumented', () => {
  const log = requestLog(...spawn('adb'));
  const android = () => run(three(log), { platform: 'android' });
  const comparison = compareOperationCounts(android(), [android()]);
  assert.equal(medianOf(row(comparison, 'spawns').target), 1);
  for (const counter of ['runner-sends', 'runner-preflights'] as const) {
    assert.deepEqual(row(comparison, counter).target, { coverage: 'not-instrumented' });
  }
  const markdown = renderOperationCounts(comparison);
  assert.match(markdown, /\*\*runner preflights\*\*: not instrumented on android/);
  assert.match(markdown, /\| 1 \/ 1 \(1–1\) \| not instrumented \| not instrumented \|/);
});

test('compares no counts between runs of mixed executable origins', () => {
  const installed: MeasuredOrigin = {
    cli: { kind: 'installed-package', version: '0.0.0' },
    sdk: { kind: 'checkout' },
  };
  const target = run(three(requestLog(...spawn('a'), ...spawn('b'))));
  const baseline = [run(three(requestLog())), run(three(requestLog()), { origin: installed })];
  const comparison = compareOperationCounts(target, baseline);
  assert.deepEqual(comparison, { compared: false });
  assert.deepEqual(operationCountWarnings(comparison), []);
  assert.match(renderOperationCounts(comparison), /Not compared/);
  // The same runs without the foreign origin are compared.
  assert.equal(operationCountWarnings(compareOperationCounts(target, [baseline[0]!])).length, 1);
});
