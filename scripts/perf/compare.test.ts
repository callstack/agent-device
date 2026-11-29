import assert from 'node:assert/strict';
import { test } from 'vitest';
import { compareRuns, renderComparison, type ComparisonRow } from './compare.ts';
import { summaryFixture, type StepFixture } from './summary.fixtures.ts';
import { parsePerfSummary } from './summary.ts';
import type { MeasuredOrigin, PerfSummary } from './types.ts';

const STEP = 'heavy-feed/snapshot';

function nights(...steps: StepFixture[][]) {
  return steps.map((night, index) => ({ summary: summaryFixture(night), label: `night ${index}` }));
}

function row(target: StepFixture[], baseline: StepFixture[][], id = STEP): ComparisonRow {
  const comparison = compareRuns(
    { summary: summaryFixture(target), label: 'tonight' },
    nights(...baseline),
  );
  return comparison.rows.find((r) => r.id === id)!;
}

const flat = (ms: number, extra: Partial<StepFixture> = {}): StepFixture[] => [
  { id: STEP, daemonMs: [ms, ms, ms], ...extra },
];

test('flags a slowdown that exceeds a quiet baseline and the relative floor', () => {
  const result = row(
    [{ id: STEP, daemonMs: [1450, 1500, 1550] }],
    [flat(1000), flat(1010), flat(990)],
  );
  assert.equal(result.timing, 'regression');
  assert.equal(result.metric, 'daemon');
  assert.equal(result.baseline?.median, 1000);
  assert.equal(result.deltaMs, 500);
  assert.equal(result.threshold, 0.2);
});

test('does not flag the same slowdown when nightly medians already swing that much', () => {
  const result = row(
    [{ id: STEP, daemonMs: [1450, 1500, 1550] }],
    [flat(500), flat(1000), flat(1500), flat(700), flat(1300)],
  );
  assert.equal(result.timing, 'unchanged');
  // 3 × scaled MAD: deviations from 1000 are 0, 300, 300, 500, 500.
  assert.ok(Math.abs(result.threshold! - (3 * 1.4826 * 300) / 1000) < 1e-9);
});

test('does not flag a large relative change below the absolute floor', () => {
  assert.equal(row(flat(60), [flat(40), flat(40), flat(40)]).timing, 'unchanged');
});

test('flags a speedup beyond noise as an improvement', () => {
  assert.equal(row(flat(500), [flat(1000), flat(1010), flat(990)]).timing, 'improvement');
});

test('withholds a timing verdict when tonight or a baseline night has fewer than three successes', () => {
  const one = (ms: number): StepFixture[] => [{ id: STEP, daemonMs: [ms] }];
  const fromOneSample = row(one(1500), [one(1000), one(1000), one(1000)]);
  assert.equal(fromOneSample.timing, 'insufficient-samples');
  assert.equal(fromOneSample.baseline?.timedNights, 0);
  // Three successes tonight still need three nights that each had three successes.
  const thinNights = row(flat(1500), [flat(1000), flat(1000), one(1000)]);
  assert.equal(thinNights.timing, 'insufficient-baseline');
  assert.equal(thinNights.baseline?.timedNights, 2);
  assert.equal(thinNights.deltaMs, 500);
});

test('withholds a timing verdict until enough nights exist', () => {
  const result = row(flat(1500), [flat(1000), flat(1000)]);
  assert.equal(result.timing, 'insufficient-baseline');
  assert.equal(result.deltaRelative, 0.5);
});

test('reports failures that no baseline night had, and failures that went away', () => {
  const clean = [flat(1000), flat(1000), flat(1000)];
  assert.equal(row(flat(1000, { failures: 1 }), clean).failures, 'new-failures');
  const failing = [
    flat(1000, { failures: 1 }),
    flat(1000, { failures: 2 }),
    flat(1000, { failures: 1 }),
  ];
  assert.equal(row(flat(1000), failing).failures, 'fixed');
  // As many failures as the worst baseline night is not a change; timing is judged as usual.
  const flaky = [flat(1000, { failures: 1 }), flat(1000), flat(1000)];
  const steady = row(flat(1000, { failures: 1 }), flaky);
  assert.equal(steady.failures, 'unchanged');
  assert.equal(steady.timing, 'unchanged');
});

test('reports worse failures over a flaky baseline and never as an improvement', () => {
  const flaky = [flat(1000, { failures: 1 }), flat(1000), flat(1000)];
  const mostlyFailing = row([{ id: STEP, daemonMs: [500], failures: 2 }], flaky);
  assert.equal(mostlyFailing.failures, 'more-failures');
  assert.equal(mostlyFailing.timing, 'insufficient-samples');
  // Enough successes, but they are the subset that still passes, so the speedup is withheld.
  const faster = row(flat(500, { failures: 2 }), flaky);
  assert.equal(faster.failures, 'more-failures');
  assert.equal(faster.timing, 'insufficient-samples');
  assert.equal(faster.deltaMs, -500);
});

test('falls back to wall time when any run lacks the daemon timer', () => {
  const result = row(flat(1000), [
    flat(1000),
    [{ id: STEP, wallMs: [1300, 1300, 1300] }],
    flat(1000),
  ]);
  assert.equal(result.metric, 'wall');
});

test('marks steps that only one side measured', () => {
  const comparison = compareRuns(
    { summary: summaryFixture([{ id: 'a/new', daemonMs: [1] }]), label: 't' },
    [{ summary: summaryFixture([{ id: 'a/old', daemonMs: [1] }]), label: 'b' }],
  );
  assert.deepEqual(
    comparison.rows.map((r) => [r.id, r.timing]),
    [
      ['a/new', 'new'],
      ['a/old', 'missing'],
    ],
  );
});

test('warns when the baseline ran on another toolchain', () => {
  const comparison = compareRuns(
    { summary: summaryFixture(flat(1000), { xcode: 'Xcode 26.3' }), label: 't' },
    [{ summary: summaryFixture(flat(1000)), label: 'b' }],
  );
  assert.equal(comparison.warnings.length, 1);
  assert.match(comparison.warnings[0]!, /xcode/);
});

test('refuses a baseline run from another platform', () => {
  const android = summaryFixture(flat(1000), { platform: 'android' });
  assert.throws(
    () =>
      compareRuns({ summary: summaryFixture(flat(1000)), label: 'tonight' }, [
        ...nights(flat(1000), flat(1000)),
        { summary: android, label: 'android night' },
      ]),
    /An ios run cannot be compared with android night \(android\)/,
  );
  const comparison = compareRuns({ summary: android, label: 'tonight' }, [
    { summary: summaryFixture(flat(1000), { platform: 'android' }), label: 'night' },
  ]);
  assert.equal(comparison.platform, 'android');
});

const installed = (version: string): MeasuredOrigin => ({
  cli: { kind: 'installed-package', version },
  sdk: { kind: 'checkout' },
});

const slower = () => summaryFixture(flat(1500));

function compareToQuietNights(target: PerfSummary, ...extra: PerfSummary[]) {
  return compareRuns({ summary: target, label: 'tonight' }, [
    ...nights(flat(1000), flat(1000), flat(1000)),
    ...extra.map((summary) => ({ summary, label: 'odd night' })),
  ]);
}

test('judges timing across versions and commits of one origin kind', () => {
  const comparison = compareRuns(
    { summary: summaryFixture(flat(1500), { origin: installed('2.0.0') }), label: 'tonight' },
    ['1.0.0', '1.1.0', '1.2.0'].map((version) => ({
      summary: summaryFixture(flat(1000), { origin: installed(version) }),
      label: version,
    })),
  );
  assert.equal(comparison.rows[0]?.timing, 'regression');
  assert.deepEqual(comparison.warnings, []);
});

test('refuses a timing verdict when one baseline run measured another origin', () => {
  const comparison = compareToQuietNights(
    slower(),
    summaryFixture(flat(1000), { origin: installed('1.0.0') }),
  );
  const [step] = comparison.rows;
  assert.equal(step?.timing, 'incomparable-origin');
  assert.equal(step?.deltaMs, null);
  assert.equal(step?.threshold, null);
  assert.equal(comparison.warnings.length, 1);
  assert.match(
    comparison.warnings[0]!,
    /^No timing verdict: .*odd night: CLI installed package 1\.0\.0, SDK checkout\./,
  );
  assert.doesNotMatch(comparison.warnings[0]!, /night 0/);
});

test('refuses a timing verdict when only the SDK origin differs', () => {
  const sdkInstalled: MeasuredOrigin = {
    cli: { kind: 'checkout' },
    sdk: { kind: 'installed-package' },
  };
  const comparison = compareToQuietNights(summaryFixture(flat(1500), { origin: sdkInstalled }));
  assert.equal(comparison.rows[0]?.timing, 'incomparable-origin');
});

test('refuses runs of unknown origin even when both sides are unknown, and keeps failures', () => {
  const origin: MeasuredOrigin = { cli: { kind: 'unknown' }, sdk: { kind: 'checkout' } };
  const comparison = compareRuns(
    { summary: summaryFixture(flat(1500, { failures: 1 }), { origin }), label: 'tonight' },
    [1, 2, 3].map((n) => ({
      summary: summaryFixture(flat(1000), { origin }),
      label: `night ${n}`,
    })),
  );
  assert.equal(comparison.rows[0]?.timing, 'incomparable-origin');
  assert.equal(comparison.rows[0]?.failures, 'new-failures');
});

test('reads an artifact without an origin record as unknown origin', () => {
  const recorded = JSON.parse(JSON.stringify(slower())) as PerfSummary;
  delete recorded.metadata.origin;
  const historical = parsePerfSummary(recorded, 'old/summary.json');
  const comparison = compareToQuietNights(slower(), historical);
  assert.deepEqual(comparison.baseline.at(-1)?.origin, {
    cli: { kind: 'unknown' },
    sdk: { kind: 'unknown' },
  });
  assert.equal(comparison.rows[0]?.timing, 'incomparable-origin');
  const markdown = renderComparison(comparison);
  assert.match(markdown, /odd night: CLI unknown origin, SDK unknown origin/);
  assert.match(markdown, /Timing was not judged/);
  assert.doesNotMatch(markdown, /No step moved beyond its noise threshold/);
});
