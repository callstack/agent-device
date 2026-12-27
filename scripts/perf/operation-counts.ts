import { originRefusal } from './compare.ts';
import { OPERATION_COUNTERS, type OperationCounter } from './profile.ts';
import { median } from './stats.ts';
import type { Measurement, PerfSummary, Platform, Sample } from './types.ts';

/** One count of one step in one run. Only `covered` carries a number, which may be zero. */
export type RunCount =
  | { coverage: 'covered'; median: number; profiled: number; successful: number }
  | { coverage: 'missing-profile' }
  | { coverage: 'no-successful-sample' }
  | { coverage: 'not-instrumented' };

export type CountRow = {
  id: string;
  counter: OperationCounter;
  target: RunCount;
  // The covered baseline nights: the median and range of their per-run medians.
  baseline: { median: number; min: number; max: number } | null;
  coveredNights: number;
  nights: number;
  // Null when either side has no covered count.
  change: 'more' | 'fewer' | 'unchanged' | null;
};

export type OperationCountComparison =
  | { compared: false }
  | { compared: true; platform: Platform; rows: CountRow[] };

type Run = { summary: PerfSummary; label: string };

/** A request log that recorded no phase is no evidence that an operation did not happen. */
function hasProfile(sample: Sample): boolean {
  return Object.keys(sample.profile?.phases ?? {}).length > 0;
}

/** The median count per request over the successful samples that have a profile. */
function countRun(
  measurement: Measurement,
  counter: OperationCounter,
  platform: Platform,
): RunCount {
  if (!counter.platforms.includes(platform)) return { coverage: 'not-instrumented' };
  const successful = measurement.samples.filter((sample) => sample.ok);
  if (successful.length === 0) return { coverage: 'no-successful-sample' };
  const counts = successful.filter(hasProfile).map((sample) => counter.count(sample.profile!));
  if (counts.length === 0) return { coverage: 'missing-profile' };
  return {
    coverage: 'covered',
    median: median(counts),
    profiled: counts.length,
    successful: successful.length,
  };
}

/** As with failures, a count changes only when it leaves the range of the baseline nights. */
function judge(target: RunCount, baseline: CountRow['baseline']): CountRow['change'] {
  if (target.coverage !== 'covered' || !baseline) return null;
  if (target.median > baseline.max) return 'more';
  return target.median < baseline.min ? 'fewer' : 'unchanged';
}

function countRow(
  target: Measurement,
  history: Measurement[],
  counter: OperationCounter,
  platform: Platform,
): CountRow {
  const now = countRun(target, counter, platform);
  const nights = history
    .map((measurement) => countRun(measurement, counter, platform))
    .flatMap((count) => (count.coverage === 'covered' ? [count.median] : []));
  const baseline =
    nights.length === 0
      ? null
      : { median: median(nights), min: Math.min(...nights), max: Math.max(...nights) };
  return {
    id: target.id,
    counter,
    target: now,
    baseline,
    coveredNights: nights.length,
    nights: history.length,
    change: judge(now, baseline),
  };
}

/**
 * Compares the operation counts of each step of `target` with the same step of the baseline runs.
 * Runs that the timing comparison refuses for their executable origin are not compared.
 */
export function compareOperationCounts(target: Run, baseline: Run[]): OperationCountComparison {
  if (originRefusal(target, baseline) !== undefined) return { compared: false };
  const { platform, measurements } = target.summary;
  const rows = measurements.flatMap((measurement) => {
    const history = baseline.flatMap((run) =>
      run.summary.measurements.filter((m) => m.id === measurement.id),
    );
    return OPERATION_COUNTERS.map((counter) => countRow(measurement, history, counter, platform));
  });
  return { compared: true, platform, rows };
}

const UNCOVERED = {
  'missing-profile': 'missing profile',
  'no-successful-sample': 'no successful sample',
  'not-instrumented': 'not instrumented',
} as const;

function describeTarget(count: RunCount): string {
  if (count.coverage !== 'covered') return UNCOVERED[count.coverage];
  const partial = count.profiled < count.successful;
  return partial
    ? `${count.median} (${count.profiled}/${count.successful} profiled)`
    : `${count.median}`;
}

function describeBaseline({ baseline, nights }: CountRow): string {
  if (baseline) return `${baseline.median} (${baseline.min}–${baseline.max})`;
  return nights === 0 ? 'no baseline' : 'no covered baseline';
}

function changedRows(comparison: OperationCountComparison): CountRow[] {
  if (!comparison.compared) return [];
  return comparison.rows.filter((row) => row.change === 'more' || row.change === 'fewer');
}

function changeTable(rows: CountRow[]): string[] {
  if (rows.length === 0) return ['No compared count left the range of the baseline nights.', ''];
  return [
    '| change | step | count | tonight | baseline median (range) | covered nights |',
    '|---|---|---|---|---|---|',
    ...rows.map(
      (row) =>
        `| ${row.change} | \`${row.id}\` | ${row.counter.label} | ${describeTarget(row.target)} | ${describeBaseline(row)} | ${row.coveredNights}/${row.nights} |`,
    ),
    '',
  ];
}

/** Steps with a successful sample that has no profile, so a count of them may be incomplete. */
function unprofiledSteps(rows: CountRow[]): string[] {
  const incomplete = rows.filter(
    ({ target }) =>
      target.coverage === 'missing-profile' ||
      (target.coverage === 'covered' && target.profiled < target.successful),
  );
  return [...new Set(incomplete.map((row) => row.id))];
}

function coverageLine(counter: OperationCounter, platform: Platform): string {
  return counter.platforms.includes(platform)
    ? `- **${counter.label}**: covered — ${counter.scope}.`
    : `- **${counter.label}**: not instrumented on ${platform}.`;
}

function allCountsTable(rows: CountRow[]): string[] {
  const steps = [...new Set(rows.map((row) => row.id))];
  const cell = (row: CountRow) =>
    row.target.coverage === 'not-instrumented'
      ? describeTarget(row.target)
      : `${describeTarget(row.target)} / ${describeBaseline(row)}`;
  return [
    '<details><summary>All operation counts (tonight / baseline)</summary>',
    '',
    `| step | ${OPERATION_COUNTERS.map((c) => c.label).join(' | ')} |`,
    `|---|${OPERATION_COUNTERS.map(() => '---|').join('')}`,
    ...steps.map(
      (id) =>
        `| \`${id}\` | ${rows
          .filter((row) => row.id === id)
          .map(cell)
          .join(' | ')} |`,
    ),
    '',
    '</details>',
    '',
  ];
}

/** Renders the count section that follows the timing comparison. */
export function renderOperationCounts(comparison: OperationCountComparison): string {
  const heading = ['### Operation counts per request', ''];
  if (!comparison.compared) {
    return [
      ...heading,
      'Not compared: the runs did not measure the same known executable origin.',
      '',
    ].join('\n');
  }
  const { platform, rows } = comparison;
  const unprofiled = unprofiledSteps(rows);
  return [
    ...heading,
    'Median per request over successful samples that have a profile. These counts never fail the run.',
    '',
    ...OPERATION_COUNTERS.map((counter) => coverageLine(counter, platform)),
    '',
    ...changeTable(changedRows(comparison)),
    ...(unprofiled.length === 0
      ? []
      : [
          `Missing profile on a successful sample (not a zero): ${unprofiled.map((id) => `\`${id}\``).join(', ')}.`,
          '',
        ]),
    ...allCountsTable(rows),
  ].join('\n');
}

/** One GitHub annotation message for each count that changed. */
export function operationCountWarnings(comparison: OperationCountComparison): string[] {
  return changedRows(comparison).map(
    (row) =>
      `${row.id}: ${describeTarget(row.target)} ${row.counter.label} per request vs ${describeBaseline(row)} baseline`,
  );
}
