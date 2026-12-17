import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

const workflows = path.resolve(import.meta.dirname, '../../.github/workflows');
const apple = parse(fs.readFileSync(path.join(workflows, 'apple.yml'), 'utf8'));

type Step = { id?: string; if?: string; run?: string; 'continue-on-error'?: boolean };

test('the manual comparison isolates its three jobs and cleans partial grants before host teardown', () => {
  const manual = parse(fs.readFileSync(path.join(workflows, 'replays-manual.yml'), 'utf8'));
  expect(manual.on.workflow_dispatch.inputs['compare-ios-smoke'].default).toBe(false);
  expect(manual.jobs['compare-ios-smoke']).toEqual({
    if: 'inputs.compare-ios-smoke',
    uses: './.github/workflows/apple.yml',
  });
  for (const id of ['manual-android', 'manual-ios']) {
    expect(manual.jobs[id].if).toBe('${{ !inputs.compare-ios-smoke }}');
  }
  expect(manual.concurrency.group).toContain(
    "inputs.compare-ios-smoke && 'comparison' || 'replay'",
  );
  const steps: Step[] = apple.jobs['smoke-apple-platform'].steps;
  const release = steps.find((step) => step.run?.includes('ios-slim.mjs release'))!;
  expect(release.if).toBe("always() && env.IOS_SLIM_WORKERS != '0'");
  expect(release['continue-on-error']).not.toBe(true);
  expect(steps.indexOf(release)).toBeGreaterThan(steps.findIndex((step) => step.id === 'ios'));
  expect(steps.indexOf(release)).toBeLessThan(steps.findIndex((step) => step.id === 'ios-cleanup'));
});

function report(workers: number[], apiStatus = 0) {
  const steps: Step[] = apple.jobs['smoke-apple'].steps;
  const script = steps.find((step) => step.run?.includes('gh api'))!.run!;
  const summary = path.join(mkdtempForTestSync('ios-job-cost-'), 'summary');
  const jobs = workers.map((count) => ({
    name: `compare-ios-smoke / Smoke Tests (ios) slim-${count}`,
    head_sha: 'revision',
    run_attempt: 2,
    status: 'completed',
    conclusion: count === 4 ? 'failure' : 'success',
    started_at: '2026-12-17T00:00:00Z',
    completed_at: '2026-12-17T00:01:01Z',
  }));
  const result = spawnSync('/bin/bash', ['-c', `gh() { cat; return ${apiStatus}; }\n${script}`], {
    input: JSON.stringify({ jobs }),
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '2',
      GITHUB_SHA: 'revision',
    },
  });
  return {
    status: result.status,
    summary: fs.readFileSync(summary, 'utf8'),
    stderr: result.stderr,
  };
}

test('job cost includes failed attempts and rounds each Mac job separately', () => {
  const result = report([4, 0, 2]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.summary).toContain('Attempt 2');
  expect(result.summary).toContain('slim-4 | revision | failure | 61 |');
  expect(result.summary.match(/0\.16 \|/g)).toHaveLength(3);
});

test('the comparison rejects partial reruns, duplicate jobs and API failures with valid JSON', () => {
  for (const result of [report([2]), report([0, 2, 2]), report([0, 2, 4], 1)]) {
    expect(result.status).toBe(1);
    expect(result.summary).toContain('partial rerun');
  }
});
