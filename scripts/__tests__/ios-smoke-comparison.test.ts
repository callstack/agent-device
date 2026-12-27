import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

const workflows = path.resolve(import.meta.dirname, '../../.github/workflows');
const apple = parse(fs.readFileSync(path.join(workflows, 'apple.yml'), 'utf8'));

type Step = { id?: string; if?: string; run?: string; 'continue-on-error'?: boolean };

test('the manual comparison isolates its three jobs and schedules cleanup before host teardown', () => {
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

test.each(['none', 'worker', 'release'])(
  'partial provisioning cleans existing workers and releases the run with failure at %s',
  (failure) => {
    const cwd = mkdtempForTestSync('ios-slim-release-');
    const tools = path.join(cwd, 'ios-tools/node_modules/.bin');
    fs.mkdirSync(tools, { recursive: true });
    fs.mkdirSync(path.join(cwd, 'bin'));
    fs.mkdirSync(path.join(cwd, 'state-slim-0'));
    fs.mkdirSync(path.join(cwd, 'state-slim-3'));
    fs.writeFileSync(path.join(cwd, 'ios-simlock-home'), cwd);
    fs.writeFileSync(
      path.join(cwd, 'bin/agent-device.mjs'),
      `import fs from 'node:fs';
       const args = process.argv.slice(2).join(' ');
       fs.appendFileSync('calls', args + '\\n');
       if (process.env.FAIL === 'worker' && args.includes('state-slim-0')) process.exit(1);`,
    );
    fs.writeFileSync(
      path.join(tools, 'simlock'),
      `#!/bin/sh
       test "$SIMLOCK_HOME" = "$RUNNER_TEMP" || exit 2
       echo "$*" >> calls
       if [ "$FAIL" = release ] && [ "$1" = release ]; then exit 1; fi`,
      { mode: 0o755 },
    );
    const script = path.resolve(import.meta.dirname, '../smoke/ios-slim.mjs');
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        "data:text/javascript,Object.defineProperty(process,'platform',{value:'darwin'})",
        script,
        'release',
      ],
      {
        cwd,
        env: {
          ...process.env,
          FAIL: failure,
          RUNNER_TEMP: cwd,
          GITHUB_ACTIONS: 'true',
          GITHUB_RUN_ID: '123',
          GITHUB_RUN_ATTEMPT: '2',
          IOS_SLIM_WORKERS: '4',
          IOS_STATE_DIR: 'state',
        },
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    expect(result.status, result.stderr).toBe(failure === 'none' ? 0 : 1);
    const calls = fs.readFileSync(path.join(cwd, 'calls'), 'utf8').trim().split('\n');
    expect(calls.slice(0, 2).sort()).toEqual([
      'daemon stop --state-dir state-slim-0 --clean',
      'daemon stop --state-dir state-slim-3 --clean',
    ]);
    expect(calls.slice(2)).toEqual(['release --run apple-123-2', 'daemon stop']);
  },
);

test('slim provisioning overlaps full checks and both finish before fixture E2E and focus verification', () => {
  const steps: (Step & { parallel?: (Step & { uses?: string })[] })[] =
    apple.jobs['smoke-apple-platform'].steps;
  const group = steps.find((step) => step.parallel?.some((member) => member.id === 'ios-full'))!;
  const full = group.parallel!.find((member) => member.id === 'ios-full')!;
  const lease = group.parallel!.find((member) => member.id === 'ios-lease')!;
  expect(full.uses).toBe('./.github/actions/smoke-ios-run');
  expect(lease.run).toContain('ios-slim.mjs lease');
  expect(lease.if).toContain("env.IOS_SLIM_WORKERS != '0'");
  expect(steps.indexOf(group)).toBeLessThan(steps.findIndex((step) => step.id === 'ios'));
  const action = parse(
    fs.readFileSync(path.join(workflows, '../actions/smoke-ios-e2e/action.yml'), 'utf8'),
  );
  const [guard, fixture, focus] = action.runs.steps;
  expect(action.inputs['slim-workers'].default).toBe('0');
  for (const step of [guard, fixture]) {
    expect(step.env.IOS_SLIM_WORKERS).toBe('${{ inputs.slim-workers }}');
  }
  expect(fixture.run).toContain('ios-slim.mjs prepare');
  expect(focus.if).toBe('${{ always() }}');
  expect(focus.run).toContain('ios-host-focus-before');
  for (const [workers, checks, leases, status] of [
    ['0', 'success', '', 0],
    ['2', 'success', 'success', 0],
    ['4', 'success', 'failure', 1],
    ['4', 'success', '', 1],
    ['4', 'failure', 'success', 1],
    ['0', 'skipped', '', 1],
  ] as const) {
    const result = spawnSync('/bin/bash', ['-c', guard.run], {
      env: { IOS_SLIM_WORKERS: workers, FULL_OUTCOME: checks, LEASE_OUTCOME: leases },
    });
    expect(result.status).toBe(status);
  }
});
