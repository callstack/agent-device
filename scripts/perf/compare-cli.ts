import fs from 'node:fs';
import path from 'node:path';
import { compareRuns, renderComparison, type Comparison } from './compare.ts';
import { REPO_ROOT } from './config.ts';
import {
  coversTarget,
  fetchSummary,
  listRuns,
  readLocalSummary,
  resolveRunRef,
  selectNightlyBaseline,
  selectRange,
  summaryArtifact,
  type NightlySource,
  type WorkflowRun,
} from './nightly-artifacts.ts';
import {
  compareOperationCounts,
  operationCountWarnings,
  renderOperationCounts,
  type OperationCountComparison,
} from './operation-counts.ts';
import type { PerfSummary, Platform } from './types.ts';

const USAGE = `Usage: pnpm perf:compare [--platform ios|android] [--to <ref>] [--from <ref>|<ref>..<ref>] [--nights <n>] [options]

Compares one perf run with earlier runs and prints a Markdown verdict per step, followed by the
per-request operation counts.

A <ref> is latest, a workflow run id, a YYYY-MM-DD date (the newest run that UTC day), or a local
path to a summary.json or a \`pnpm perf\` output directory.

  --platform <name>     ios or android (default: ios). Nightly runs are read from
                        perf-<platform>-summary; every compared run must be of this platform.
  --to <ref>            Run to judge (default: latest).
  --from <ref>          Baseline run, or an inclusive range <ref>..<ref> of runs of any trigger.
                        Without it the baseline is the --nights scheduled nights before --to.
  --nights <n>          Rolling baseline size in UTC nights, one scheduled run each (default: 7).
  --branch <name>       Branch whose nightly runs are listed (default: main).
  --repo <owner/name>   Repository (default: $GITHUB_REPOSITORY or callstack/agent-device).
  --workflow <file>     Workflow file (default: perf-nightly.yml).
  --cache-dir <dir>     Download cache (default: .tmp/perf-nightly).
  --exclude-run <id>    Never use this run as baseline (repeatable).
  --out <dir>           Also write comparison.json and comparison.md there.
  --github              Append the Markdown to $GITHUB_STEP_SUMMARY and annotate flagged steps
                        and changed operation counts.`;

type Options = {
  platform: Platform;
  to: string;
  from?: string;
  nights: number;
  out?: string;
  github: boolean;
  exclude: Set<string>;
  source: NightlySource;
};

function parse(argv: string[]): Options {
  const options: Options = {
    platform: 'ios',
    to: 'latest',
    nights: 7,
    github: false,
    exclude: new Set(),
    source: {
      repo: process.env.GITHUB_REPOSITORY ?? 'callstack/agent-device',
      workflow: 'perf-nightly.yml',
      branch: 'main',
      artifact: summaryArtifact('ios'),
      cacheDir: path.join(REPO_ROOT, '.tmp', 'perf-nightly'),
    },
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${flag}`);
      return next;
    };
    switch (flag) {
      case '--platform': {
        const platform = value();
        if (platform !== 'ios' && platform !== 'android')
          throw new Error('--platform must be ios or android');
        options.platform = platform;
        options.source.artifact = summaryArtifact(platform);
        break;
      }
      case '--to':
        options.to = value();
        break;
      case '--from':
        options.from = value();
        break;
      case '--nights': {
        const n = Number(value());
        if (!Number.isInteger(n) || n < 1) throw new Error('--nights must be a positive integer');
        options.nights = n;
        break;
      }
      case '--branch':
        options.source.branch = value();
        break;
      case '--repo':
        options.source.repo = value();
        break;
      case '--workflow':
        options.source.workflow = value();
        break;
      case '--cache-dir':
        options.source.cacheDir = path.resolve(value());
        break;
      case '--exclude-run':
        options.exclude.add(value());
        break;
      case '--out':
        options.out = path.resolve(value());
        break;
      case '--github':
        options.github = true;
        break;
      case '--help':
      case '-h':
        process.stdout.write(`${USAGE}\n`);
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown flag: ${flag}\n\n${USAGE}`);
    }
  }
  return options;
}

type Loaded = { summary: PerfSummary; label: string; run?: WorkflowRun };

function main(): void {
  const options = parse(process.argv.slice(2));
  let runs: WorkflowRun[] | undefined;
  const allRuns = (): WorkflowRun[] => (runs ??= [...listRuns(options.source)]);
  const runLabel = (run: WorkflowRun) => `run ${run.id} (${run.createdAt.slice(0, 10)})`;
  const load = (ref: string): Loaded => {
    if (fs.existsSync(ref))
      return { summary: readLocalSummary(ref), label: path.basename(path.resolve(ref)) };
    const summaries = new Map<string, PerfSummary>();
    const run = resolveRunRef(ref, allRuns(), (candidate) => {
      const summary = fetchSummary(options.source, candidate);
      if (summary) summaries.set(candidate.id, summary);
      return summary !== undefined;
    });
    if (!run)
      throw new Error(
        `No completed ${options.source.workflow} run on ${options.source.branch} matches ${ref} with a ${options.source.artifact} artifact.`,
      );
    return { summary: summaries.get(run.id)!, label: runLabel(run), run };
  };
  const loadRuns = (candidates: WorkflowRun[]): Loaded[] =>
    candidates.flatMap((run) => {
      const summary = fetchSummary(options.source, run);
      return summary ? [{ summary, label: runLabel(run), run }] : [];
    });

  const target = load(options.to);
  if (target.summary.platform !== options.platform) {
    throw new Error(
      `${target.label} is an ${target.summary.platform} run; pass --platform ${target.summary.platform}.`,
    );
  }
  const exclude = new Set([...options.exclude, ...(target.run ? [target.run.id] : [])]);
  let baseline: Loaded[];
  if (options.from?.includes('..')) {
    const [fromRef, toRef] = options.from.split('..');
    const range = selectRange(allRuns(), fromRef!, toRef!).filter((run) => !exclude.has(run.id));
    baseline = loadRuns(range);
  } else if (options.from) {
    baseline = [load(options.from)];
  } else {
    const before = target.run?.createdAt ?? target.summary.startedAt;
    baseline = selectNightlyBaseline(
      runs ?? listRuns(options.source),
      { before, exclude, nights: options.nights },
      (run) => {
        const summary = fetchSummary(options.source, run);
        return summary && coversTarget(summary, target.summary) ? summary : undefined;
      },
    ).map(({ run, value }) => ({ summary: value, label: runLabel(run), run }));
  }

  const comparison = compareRuns(target, baseline);
  const counts = compareOperationCounts(target, baseline);
  const markdown = `${renderComparison(comparison)}\n${renderOperationCounts(counts)}`;
  process.stdout.write(`${markdown}\n`);
  if (options.out) writeComparison(comparison, markdown, options.out);
  if (options.github) publishToGitHub(comparison, counts, markdown);
}

function writeComparison(comparison: Comparison, markdown: string, dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'comparison.json'), `${JSON.stringify(comparison, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'comparison.md'), markdown);
}

function publishToGitHub(
  comparison: Comparison,
  counts: OperationCountComparison,
  markdown: string,
): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) fs.appendFileSync(summaryPath, `${markdown}\n`);
  for (const row of comparison.rows) {
    if (row.timing === 'regression') {
      process.stdout.write(
        `::warning title=perf regression::${row.id}: median ${row.target?.median.toFixed(0)} ms vs ${row.baseline?.median.toFixed(0)} ms baseline\n`,
      );
    }
    if (row.failures === 'new-failures' || row.failures === 'more-failures') {
      process.stdout.write(
        `::warning title=perf ${row.failures}::${row.id}: ${row.target?.failures}/${row.target?.samples} samples failed\n`,
      );
    }
  }
  for (const message of operationCountWarnings(counts)) {
    process.stdout.write(`::warning title=perf operation count::${message}\n`);
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`[perf:compare] ${(error as Error).message}\n`);
  process.exit(1);
}
