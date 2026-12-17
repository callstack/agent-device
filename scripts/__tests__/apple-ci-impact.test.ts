import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { parse } from 'yaml';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  selectAppleBridgeProof,
  selectIosSmoke,
  selectIosXctests,
  selectMacosSmoke,
} from '../apple-ci-impact.ts';
import { runnableSteps } from '../gate/workflows.ts';
import { selectChecks } from '../check-affected/model.ts';

const repoRoot = path.resolve(import.meta.dirname, '../..');

type AppleStep = {
  name?: string;
  id?: string;
  uses?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  'continue-on-error'?: boolean;
  parallel?: AppleStep[];
};

function appleWorkflow() {
  const doc = parse(
    fs.readFileSync(path.join(repoRoot, '.github/workflows/apple.yml'), 'utf8'),
  ) as {
    jobs: Record<
      string,
      {
        steps: AppleStep[];
        strategy?: { matrix: string; 'fail-fast': boolean };
        needs?: string;
        outputs?: Record<string, string>;
        if?: string;
        'runs-on'?: string;
        env?: Record<string, string>;
      }
    >;
  };
  expect(Object.keys(doc.jobs)).toHaveLength(4);
  return doc;
}

function appleJob() {
  return appleWorkflow().jobs['smoke-apple-platform']!;
}

test('Apple smoke gives each platform an independent runner and cleanup', () => {
  const { strategy } = appleJob();
  const steps = runnableSteps(appleJob().steps);
  expect(strategy?.['fail-fast']).toBe(false);
  expect(strategy?.matrix).toBe(
    `\${{ fromJSON(github.event_name == 'workflow_dispatch'
  && '{"platform":["ios"],"slim":[0,2,4]}'
  || '{"platform":["ios","macos"]}') }}`,
  );
  expect(steps.filter((step) => step.uses?.startsWith('actions/checkout@'))).toHaveLength(1);
  expect(steps.filter((step) => step.uses === './.github/actions/setup-node-pnpm')).toHaveLength(1);
  expect(steps.filter((step) => step.with?.gate === 'build')).toHaveLength(1);
  const ios = steps.find((step) => step.id === 'ios')!;
  const macos = steps.find((step) => step.id === 'macos')!;
  expect(ios.uses).toBe('./.github/actions/smoke-ios-run');
  expect(macos.uses).toBe('./.github/actions/smoke-macos');
  expect(macos.if).not.toContain('steps.ios-cleanup');
  for (const variable of ['AGENT_DEVICE_STATE_DIR', 'AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH']) {
    expect(ios.env?.[variable]).toBeTruthy();
    expect(macos.env?.[variable]).toBeTruthy();
    expect(ios.env?.[variable]).not.toBe(macos.env?.[variable]);
  }
  for (const phase of [ios, macos]) {
    expect(phase['continue-on-error']).toBe(true);
    const cleanup = steps.find((step) => step.id === `${phase.id}-cleanup`)!;
    expect(steps.indexOf(cleanup)).toBeGreaterThan(steps.indexOf(phase));
    expect(cleanup.if).toContain(`steps.${phase.id}-impact.outputs.run != 'false'`);
    expect(cleanup.if).toContain('always()');
    expect(cleanup['continue-on-error']).toBe(true);
    expect(cleanup.env?.AGENT_DEVICE_STATE_DIR).toBe(phase.env?.AGENT_DEVICE_STATE_DIR);
    expect(cleanup.run?.trim()).toBe(
      phase === ios ? 'bash scripts/teardown-ios-smoke.sh' : 'pnpm clean:daemon',
    );
  }
});

test('the macOS runner build finishes before the source checks and host smoke start together', () => {
  const steps = appleJob().steps;
  const buildIndex = steps.findIndex((step) => step.with?.gate === 'swift-runner-macos');
  const groupIndex = steps.findIndex((step) =>
    step.parallel?.some((member) => member.id === 'macos'),
  );
  expect(buildIndex).toBeGreaterThanOrEqual(0);
  expect(groupIndex).toBeGreaterThan(buildIndex);
  const members = steps[groupIndex]!.parallel!;
  const sources = members.find(
    (step) => step.uses === './.github/actions/check-macos-runner-sources',
  )!;
  const host = members.find((step) => step.id === 'macos')!;
  expect(host.if).toContain("steps.macos-runner-build.outcome == 'success'");
  expect(sources.if).toBe(host.if);
  expect(sources['continue-on-error']).not.toBe(true);
});

test('the tvOS/visionOS/watchOS runner build job compiles only on runner-owning PRs', () => {
  const { jobs } = appleWorkflow();
  const selector = jobs['select-runner-build']!;
  expect(selector['runs-on']).toBe('blacksmith-2vcpu-ubuntu-2404');
  expect(selector.if).toBe(
    "${{ github.event_name == 'pull_request' && !github.event.pull_request.draft }}",
  );
  expect(selector.outputs?.run).toBe('${{ steps.runner-impact.outputs.run }}');
  const job = jobs['build-runner-tvos-visionos-watchos']!;
  expect(job.needs).toBe('select-runner-build');
  expect(job.if).toBe(
    "${{ !cancelled() && !github.event.pull_request.draft && github.event_name != 'workflow_dispatch' && needs.select-runner-build.outputs.run != 'false' }}",
  );
  expect(job['runs-on']).toBe('blacksmith-6vcpu-macos-26');
  const steps = job.steps.flatMap((step) => [step, ...(step.parallel ?? [])]);
  const select = selector.steps.find((step) => step.id === 'runner-impact')!;
  expect(select.run).toContain(
    'scripts/device-lane-impact.ts swift-runner-tvos swift-runner-visionos swift-runner-watchos',
  );
  const builds = steps.filter((step) => step.uses === './.github/actions/setup-apple-runner-build');
  expect(
    builds.map((step) => [
      step.with?.gate,
      step.with?.['xcuitest-platform'],
      step.with?.['xcuitest-destination'],
    ]),
  ).toEqual([
    ['swift-runner-tvos', 'tvos', 'generic/platform=tvOS Simulator'],
    ['swift-runner-visionos', 'visionos', 'generic/platform=visionOS Simulator'],
    ['swift-runner-watchos', 'watchos', 'generic/platform=watchOS Simulator'],
  ]);
  for (const build of builds) {
    expect(build.if).toBeUndefined();
    expect(build.with?.['derived-path']).toMatch(/^\$\{\{ env\.\w+_DERIVED_PATH \}\}$/);
    expect(build.env?.AGENT_DEVICE_XCUITEST_ARCHS).toBe('arm64');
  }
  for (const variable of ['TVOS_DERIVED_PATH', 'VISIONOS_DERIVED_PATH', 'WATCHOS_DERIVED_PATH']) {
    expect(job.env?.[variable]).toContain('runner-derived');
  }
  // The selector behind the job's path filter: runner sources select the new checks, unrelated
  // production TypeScript selects none of them, so the macOS minutes are spent only on runner PRs.
  const runnerPlan = selectChecks({ changedFiles: ['apple/runner/Sources/Runner/Main.swift'] });
  expect(runnerPlan.checks).toContain('swift-runner-tvos');
  expect(runnerPlan.checks).toContain('swift-runner-visionos');
  expect(runnerPlan.checks).toContain('swift-runner-watchos');
  const tsPlan = selectChecks({ changedFiles: ['src/platform-runtime.ts'] });
  expect(tsPlan.checks).not.toContain('swift-runner-tvos');
  expect(tsPlan.checks).not.toContain('swift-runner-visionos');
  expect(tsPlan.checks).not.toContain('swift-runner-watchos');
});

test.each(['ios', 'macos'] as const)('the %s job selects only its own platform', (platform) => {
  for (const target of ['ios', 'macos']) {
    const step = appleJob().steps.find((step) => step.id === `${target}-impact`)!;
    expect(step.env?.APPLE_PLATFORM).toBe('${{ matrix.platform }}');
    const output = path.join(mkdtempForTestSync('apple-platform-selection-'), 'output');
    const result = spawnSync(
      '/bin/bash',
      [
        '-c',
        `
      set -euo pipefail
      node() { echo 'run=true' >> "$GITHUB_OUTPUT"; }
      ${step.run}
    `,
      ],
      {
        env: { ...process.env, APPLE_PLATFORM: platform, GITHUB_OUTPUT: output },
        encoding: 'utf8',
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(output, 'utf8').trim()).toBe(`run=${target === platform}`);
  }
});

test.each([
  ['success', 0],
  ['failure', 1],
  ['cancelled', 1],
  ['skipped', 1],
])('the stable Apple status requires matrix success: %s', (outcome, expected) => {
  const job = appleWorkflow().jobs['smoke-apple']!;
  expect(job.needs).toBe('smoke-apple-platform');
  expect(job.if).toBe('${{ always() && !github.event.pull_request.draft }}');
  const step = job.steps[0]!;
  expect(step.env?.RESULT).toBe('${{ needs.smoke-apple-platform.result }}');
  const result = spawnSync('/bin/bash', ['-c', step.run!], {
    env: { ...process.env, RESULT: outcome },
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(expected);
});

test.runIf(process.platform === 'darwin')(
  'hosted prompt cleanup refuses local execution before inspecting UI',
  () => {
    const result = spawnSync(
      'osascript',
      [path.join(repoRoot, 'scripts/decline-hosted-compute-local-network.applescript')],
      {
        env: { ...process.env, GITHUB_ACTIONS: 'false' },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('This cleanup is only for GitHub Actions runners.');
  },
);

test.each([
  ['clean', {}, 0],
  ['local invocation', { GITHUB_ACTIONS: 'false' }, 1],
  ['daemon cleanup fails', { FIXTURE_DAEMON_FAIL: '1' }, 1],
  ['simulator remains booted', { FIXTURE_BOOTED: '1' }, 1],
  ['XCTest runner remains', { FIXTURE_PROCESSES: '/tmp/AgentDeviceRunnerUITests-Runner' }, 1],
  [
    'xcodebuild remains',
    { FIXTURE_PROCESSES: '/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild' },
    1,
  ],
  ['focus not restored', { FIXTURE_FOCUS: 'com.apple.Simulator' }, 1],
] as const)(
  'between-phase teardown preserves host isolation: %s',
  (_label, overrides, expected) => {
    const directory = mkdtempForTestSync('apple-teardown-');
    const calls = path.join(directory, 'calls.ndjson');
    const stub = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify({ name, args }) + '\\n');
if (name === 'pnpm' && process.env.FIXTURE_DAEMON_FAIL === '1') process.exit(1);
if (name === 'xcrun' && args.includes('list')) console.log(JSON.stringify({ devices: { ios: [{ udid: 'fixture-ios', state: process.env.FIXTURE_BOOTED === '1' ? 'Booted' : 'Shutdown' }] } }));
if (name === 'ps') console.log(process.env.FIXTURE_PROCESSES || '');
if (name === 'osascript' && args.join(' ').includes('get bundle identifier')) console.log(process.env.FIXTURE_FOCUS || 'com.apple.finder');
`;
    for (const command of ['pnpm', 'xcrun', 'osascript', 'ps', 'screencapture'])
      fs.writeFileSync(path.join(directory, command), stub, { mode: 0o755 });
    const result = spawnSync('/bin/bash', [path.join(repoRoot, 'scripts/teardown-ios-smoke.sh')], {
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        GITHUB_ACTIONS: 'true',
        FIXTURE_CALLS: calls,
        ...overrides,
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(expected);
    const invoked = fs.existsSync(calls)
      ? fs
          .readFileSync(calls, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { name: string; args: string[] })
      : [];
    if ('GITHUB_ACTIONS' in overrides && overrides.GITHUB_ACTIONS === 'false') {
      expect(invoked).toEqual([]);
    } else {
      expect(invoked.slice(0, 3)).toEqual([
        { name: 'pnpm', args: ['clean:daemon'] },
        { name: 'xcrun', args: ['simctl', 'shutdown', 'all'] },
        {
          name: 'osascript',
          args: [
            '-e',
            'if application "Simulator" is running then tell application "Simulator" to quit',
          ],
        },
      ]);
      expect(invoked).toContainEqual({
        name: 'osascript',
        args: ['scripts/decline-hosted-compute-local-network.applescript'],
      });
    }
  },
);

test('the workflow resolves the optional physical device variable before entering composites', () => {
  const ios = appleJob().steps.find((step) => step.id === 'ios')!;
  expect(ios.env?.IOS_UDID).toBe('${{ vars.IOS_UDID }}');
  for (const action of ['smoke-ios-run']) {
    const source = fs.readFileSync(
      path.join(repoRoot, `.github/actions/${action}/action.yml`),
      'utf8',
    );
    expect(source).not.toMatch(/\$\{\{\s*vars\./);
  }
});

test('Apple uploads shared diagnostics once and retains both platform logs after cleanup', () => {
  const steps = runnableSteps(appleJob().steps);
  const uploads = steps.filter(
    (step) => step.uses === './.github/actions/upload-agent-device-artifacts',
  );
  expect(uploads).toHaveLength(1);
  const upload = uploads[0]!;
  expect(upload.if).toBe('always()');
  for (const platform of ['ios', 'macos']) {
    const phase = steps.find((step) => step.id === platform)!;
    const cleanup = steps.find((step) => step.id === `${platform}-cleanup`)!;
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(cleanup));
    const state = phase.env!.AGENT_DEVICE_STATE_DIR!;
    const derived = phase.env!.AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH!;
    if (platform === 'ios') {
      expect(upload.with?.['agent-state-dir']).toBe(state);
      expect(upload.with?.['runner-derived-path']).toBe(derived);
    } else {
      expect(upload.with?.['additional-paths']?.trim().split(/\r?\n/)).toEqual([
        `${state}/daemon.log`,
        `${state}/sessions/**`,
        `${derived}/.agent-device-runner-cache.json`,
        `${derived}/Logs/**`,
        '${{ env.IOS_STATE_DIR }}-slim-*/daemon.log',
        '${{ env.IOS_STATE_DIR }}-slim-*/sessions/**',
        '${{ env.IOS_DERIVED_PATH }}-slim-*/.agent-device-runner-cache.json',
        '${{ env.IOS_DERIVED_PATH }}-slim-*/Logs/**',
      ]);
    }
    const action = fs.readFileSync(
      path.join(
        repoRoot,
        `.github/actions/smoke-${platform === 'ios' ? 'ios-run' : platform}/action.yml`,
      ),
      'utf8',
    );
    expect(action).not.toContain('./.github/actions/upload-agent-device-artifacts');
  }
  const helper = parse(
    fs.readFileSync(
      path.join(repoRoot, '.github/actions/upload-agent-device-artifacts/action.yml'),
      'utf8',
    ),
  ) as { inputs: Record<string, { default?: string }>; runs: { steps: AppleStep[] } };
  expect(helper.inputs['additional-paths']?.default).toBe('');
  const paths = helper.runs.steps[0]!.with!.path!;
  for (const path of [
    'test/artifacts/**',
    'test/screenshots/**',
    '~/.agent-device/logs/**',
    '${{ inputs.additional-paths }}',
  ]) {
    expect(paths.split(/\r?\n/).filter((entry) => entry === path)).toHaveLength(1);
  }
});

test.each([
  ['all successful', {}, 0],
  [
    'iOS not selected',
    { IOS_SELECTED: 'false', IOS_OUTCOME: 'skipped', IOS_CLEANUP_OUTCOME: 'skipped' },
    0,
  ],
  ['unselected iOS unexpectedly ran', { IOS_SELECTED: 'false' }, 1],
  ['selected iOS fails', { IOS_SELECTED: 'true', IOS_OUTCOME: 'failure' }, 1],
  ['iOS fails', { IOS_OUTCOME: 'failure' }, 1],
  ['macOS source checks fail', { MACOS_SOURCES_OUTCOME: 'failure' }, 1],
  ['selected macOS source checks skipped', { MACOS_SOURCES_OUTCOME: 'skipped' }, 1],
  ['macOS fails', { MACOS_OUTCOME: 'failure' }, 1],
  ['iOS silently skipped', { IOS_OUTCOME: 'skipped' }, 1],
  ['macOS silently skipped', { MACOS_OUTCOME: 'skipped' }, 1],
  ['iOS cleanup fails', { IOS_CLEANUP_OUTCOME: 'failure' }, 1],
  ['macOS cleanup fails', { MACOS_CLEANUP_OUTCOME: 'failure' }, 1],
  [
    'macOS not selected',
    {
      MACOS_SELECTED: 'false',
      MACOS_SOURCES_OUTCOME: 'skipped',
      MACOS_OUTCOME: 'skipped',
      MACOS_CLEANUP_OUTCOME: 'skipped',
    },
    0,
  ],
  [
    'unselected macOS parallel members have no reported outcome',
    {
      MACOS_SELECTED: 'false',
      MACOS_SOURCES_OUTCOME: '',
      MACOS_OUTCOME: '',
      MACOS_CLEANUP_OUTCOME: 'skipped',
    },
    0,
  ],
  ['selected macOS source checks have no outcome', { MACOS_SOURCES_OUTCOME: '' }, 1],
  ['selected macOS host smoke has no outcome', { MACOS_OUTCOME: '' }, 1],
  ['unselected macOS unexpectedly ran', { MACOS_SELECTED: 'false' }, 1],
  [
    'no phase selected',
    {
      IOS_SELECTED: 'false',
      IOS_OUTCOME: 'skipped',
      MACOS_SELECTED: 'false',
      MACOS_SOURCES_OUTCOME: 'skipped',
      MACOS_OUTCOME: 'skipped',
      IOS_CLEANUP_OUTCOME: 'skipped',
      MACOS_CLEANUP_OUTCOME: 'skipped',
    },
    0,
  ],
  [
    'cleanup skipped while a phase ran',
    { IOS_SELECTED: 'false', IOS_OUTCOME: 'skipped', MACOS_CLEANUP_OUTCOME: 'skipped' },
    1,
  ],
] as const)('the final Apple status guard preserves failure: %s', (_label, overrides, expected) => {
  const guard = appleJob().steps.find((step) => step.env?.IOS_OUTCOME)!;
  expect(guard.if).toBe('always()');
  expect(guard.env).toEqual({
    IOS_SELECTED: '${{ steps.ios-impact.outputs.run }}',
    IOS_OUTCOME: '${{ steps.ios.outcome }}',
    MACOS_SELECTED: '${{ steps.macos-impact.outputs.run }}',
    MACOS_OUTCOME: '${{ steps.macos.outcome }}',
    MACOS_SOURCES_OUTCOME: '${{ steps.macos-sources.outcome }}',
    IOS_CLEANUP_OUTCOME: '${{ steps.ios-cleanup.outcome }}',
    MACOS_CLEANUP_OUTCOME: '${{ steps.macos-cleanup.outcome }}',
    // A hoisted step that fails leaves the phase skipped, so the summary names them.
    IOS_SETUP_OUTCOMES:
      'canary=${{ steps.host-focus-canary.outcome }} boot=${{ steps.ios-simulator.outcome }} runner=${{ steps.ios-runner-build.outcome }} fixture=${{ steps.fixture-app.outcome }}',
  });
  const result = spawnSync('/bin/bash', ['-c', guard.run!], {
    env: {
      ...process.env,
      IOS_SELECTED: 'true',
      IOS_OUTCOME: 'success',
      MACOS_SELECTED: 'true',
      MACOS_OUTCOME: 'success',
      MACOS_SOURCES_OUTCOME: 'success',
      IOS_CLEANUP_OUTCOME: 'success',
      MACOS_CLEANUP_OUTCOME: 'success',
      IOS_SETUP_OUTCOMES: 'canary=success boot=success runner=success fixture=success',
      ...overrides,
      GITHUB_STEP_SUMMARY: path.join(mkdtempForTestSync('apple-smoke-status-'), 'summary.md'),
    },
    encoding: 'utf8',
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(expected);
});

test('iOS smoke uses affected-check ownership and fails open on uncertain diffs', () => {
  const steps = appleJob().steps;
  const select = steps.find((step) => step.id === 'ios-impact')!;
  const ios = steps.find((step) => step.id === 'ios')!;
  expect(select.run).toContain('scripts/apple-ci-impact.ts smoke');
  expect(ios.if).toContain("steps.ios-impact.outputs.run != 'false'");
  for (const file of [
    'src/foo.test.ts',
    'packages/platform-android/src/index.ts',
    'test/integration/replays/macos/basic.ad',
  ]) {
    expect(selectIosSmoke('pull_request', [file]).run, file).toBe(false);
  }
  for (const file of [
    'packages/platform-apple/src/index.ts',
    'src/index.ts',
    '.github/actions/smoke-ios-run/action.yml',
    'examples/test-app/src/App.tsx',
  ]) {
    expect(selectIosSmoke('pull_request', [file]).run, file).toBe(true);
  }
  expect(selectIosSmoke('pull_request', ['src/foo.test.ts', 'src/index.ts']).run).toBe(true);
  expect(selectIosSmoke('pull_request', null).run).toBe(true);
  expect(selectIosSmoke('pull_request', []).run).toBe(true);
  expect(selectIosSmoke('push', ['src/foo.test.ts']).run).toBe(true);
});

test('macOS smoke uses affected-check ownership and keeps the bridge proof inputs', () => {
  const steps = runnableSteps(appleJob().steps);
  const select = steps.find((step) => step.id === 'macos-impact')!;
  const build = steps.find((step) => step.id === 'build')!;
  const macos = steps.find((step) => step.id === 'macos')!;
  expect(select.run).toContain('scripts/apple-ci-impact.ts macos');
  expect(steps.indexOf(select)).toBeLessThan(steps.indexOf(build));
  expect(build.if).toContain("steps.macos-impact.outputs.run != 'false'");
  expect(macos.if).toContain("steps.macos-impact.outputs.run != 'false'");
  for (const file of [
    'src/foo.test.ts',
    'packages/daemon/src/sessions/__tests__/session.test.ts',
    'packages/platform-android/src/index.ts',
    'test/integration/replays/ios/basic.ad',
  ]) {
    expect(selectMacosSmoke('pull_request', [file]).run, file).toBe(false);
  }
  for (const file of [
    'packages/platform-apple/src/foldable/fold-helper-cache.test.ts',
    'packages/platform-apple/src/index.ts',
    'src/index.ts',
    '.github/actions/smoke-macos/action.yml',
  ]) {
    expect(selectMacosSmoke('pull_request', [file]).run, file).toBe(true);
  }
  expect(selectMacosSmoke('pull_request', null).run).toBe(true);
  expect(selectMacosSmoke('push', ['src/foo.test.ts']).run).toBe(true);
});

function cacheInputs(action: string, stepId = 'source-hash'): string[] {
  const doc = parse(action) as { runs?: { steps?: Array<{ id?: string; run?: string }> } };
  const hashStep = doc.runs?.steps?.find((step) => step.id === stepId)?.run ?? '';
  const expressions = [...hashStep.matchAll(/hashFiles\(([\s\S]*?)\)/g)];
  expect(expressions.length).toBeGreaterThan(0);
  return expressions.flatMap((expression) =>
    [...expression[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!),
  );
}

type WorkflowStep = { run?: string; with?: { gate?: string } };

/**
 * Index of the first workflow step matching a predicate, counted across every job in file order,
 * or -1. Steps are located by the command they run or the gate they invoke rather than by their
 * title, and through the same YAML parser the assertions below already use, so a step renamed for
 * scope reasons — or a `run:` block reindented — is not mistaken for a sequencing regression.
 */
function workflowStepIndex(workflow: string, matches: (step: WorkflowStep) => boolean): number {
  const doc = parse(workflow) as {
    jobs?: Record<string, { steps?: WorkflowStep[] }>;
    runs?: { steps?: WorkflowStep[] };
  };
  return (
    doc.runs?.steps ?? Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? [])
  ).findIndex(matches);
}

test('native runner build-cache inputs trigger the PR XCTest lane', () => {
  const action = fs.readFileSync(
    path.join(repoRoot, '.github/actions/setup-apple-runner-build/action.yml'),
    'utf8',
  );
  expect(cacheInputs(action).filter((input) => input.startsWith('packages/'))).toEqual([]);
  expect(cacheInputs(action).filter((input) => input.endsWith('.ts'))).toEqual([]);
  const uncovered = (text: string) =>
    cacheInputs(text)
      .filter((input) => !input.startsWith('!'))
      .filter((input) => {
        const path = input.replace(/\*\*?$/, 'probe.ts');
        const plan = selectChecks({ changedFiles: [path] });
        return !plan.failOpen && !plan.checks.includes('swift-runner-ios');
      });
  expect(uncovered(action)).toEqual([]);
  expect(
    uncovered(action.replace('apple/runner/**', 'packages/platform-apple/src/snapshot-source/**')),
  ).toEqual(['packages/platform-apple/src/snapshot-source/**']);
  expect(
    uncovered(
      action.replace(
        'hashFiles(',
        "hashFiles('packages/platform-apple/src/foldable/**',\n          ",
      ),
    ),
  ).toEqual(['packages/platform-apple/src/foldable/**']);
});

type AppleRunnerBuildStep = {
  id?: string;
  name?: string;
  env?: Record<string, string>;
  if?: string;
  run?: string;
  with?: Record<string, string>;
};

function appleRunnerBuildAction(): {
  text: string;
  steps: AppleRunnerBuildStep[];
  inputs: Record<string, { required?: boolean; default?: string }>;
} {
  const action = fs.readFileSync(
    path.join(repoRoot, '.github/actions/setup-apple-runner-build/action.yml'),
    'utf8',
  );
  const doc = parse(action) as {
    inputs?: Record<string, { required?: boolean; default?: string }>;
    runs: { steps: AppleRunnerBuildStep[] };
  };
  return { text: action, steps: doc.runs.steps, inputs: doc.inputs ?? {} };
}

/**
 * The metadata writer resolves the build identity from these two values, so a job that omitted
 * them must be refused when it starts rather than at re-publish time, after a full build.
 */
test('the Apple runner build action requires the identity its metadata writer reads', () => {
  const { inputs } = appleRunnerBuildAction();
  expect(inputs['xcuitest-platform']).toEqual({
    required: true,
    description: expect.stringContaining('AGENT_DEVICE_XCUITEST_PLATFORM'),
  });
  expect(inputs['xcuitest-destination']).toEqual({
    required: true,
    description: expect.stringContaining('AGENT_DEVICE_XCUITEST_DESTINATION'),
  });
});

test('Apple runner build cache uses only declared source and schema hashes', () => {
  const { text, steps } = appleRunnerBuildAction();
  const restoreIndex = steps.findIndex((step) => step.name === 'Restore Apple runner build cache');
  expect(steps.filter((step) => step.run?.includes('hashFiles(')).map((step) => step.id)).toEqual([
    'source-hash',
    'cache-schema',
  ]);
  expect(cacheInputs(text, 'cache-schema')).toEqual([
    '.github/actions/setup-apple-runner-build/action.yml',
    'scripts/build-xcuitest-apple.sh',
  ]);
  expect(steps[restoreIndex]?.with?.key).toContain('steps.cache-schema.outputs.value');
  // Restoring under a prefix would hand a job products whose content manifest belongs to
  // another identity, so the cache is exact-match only and the source hash must be in the key.
  expect(steps[restoreIndex]?.with?.key).toContain('steps.source-hash.outputs.value');
  expect(steps[restoreIndex]?.with?.['restore-keys']).toBeUndefined();
  expect(cacheInputs(text)).not.toContain('scripts/patch-xcuitest-runner-icon.ts');
});

test('restored native products are rebuilt before caching and icon patching', () => {
  const { steps } = appleRunnerBuildAction();
  const restoreIndex = steps.findIndex((step) => step.name === 'Restore Apple runner build cache');
  const buildIndex = steps.findIndex(
    (step) => step.name === 'Verify Apple runner artifacts with Xcode',
  );
  const saveIndex = steps.findIndex((step) => step.name === 'Save Apple runner build cache');
  const patchIndex = steps.findIndex((step) => step.name === 'Patch XCTest runner icon');
  const republishIndex = steps.findIndex(
    (step) => step.name === 'Re-publish Apple runner cache metadata',
  );
  expect(buildIndex).toBeGreaterThan(restoreIndex);
  expect(steps[buildIndex]?.if).toBeUndefined();
  expect(steps[buildIndex]?.env?.AGENT_DEVICE_XCUITEST_SKIP_ICON_PATCH).toBe('1');
  expect(saveIndex).toBeGreaterThan(buildIndex);
  expect(steps[saveIndex]?.if).toContain("cache-hit != 'true'");
  expect(patchIndex).toBeGreaterThan(saveIndex);
  expect(steps[patchIndex]?.if).toBeUndefined();
  expect(steps[patchIndex]?.run).toContain('scripts/patch-xcuitest-runner-icon.ts');
  // The cache is saved unpatched, so the manifest that ships inside it certifies unpatched
  // bytes. The tree that actually runs is republished after the patch rewrote those bytes.
  expect(republishIndex).toBeGreaterThan(patchIndex);
  expect(steps[republishIndex]?.run).toContain('scripts/write-xcuitest-cache-metadata.ts');
  expect(steps[republishIndex]?.run).toContain('agent-device-build-for-testing.log');
  expect(fs.readFileSync(path.join(repoRoot, 'scripts/build-xcuitest-apple.sh'), 'utf8')).toContain(
    'if ! is_truthy "${AGENT_DEVICE_XCUITEST_SKIP_ICON_PATCH:-}"; then',
  );
});

test('the PR workflow applies the impact decision to the XCTest step', () => {
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github/actions/smoke-ios-run/action.yml'),
    'utf8',
  );
  expect(workflow).toContain('node --experimental-strip-types scripts/apple-ci-impact.ts xctest');
  expect(workflow).toMatch(
    /- name: Run iOS runner platform checks\n\s+id: ios-xctest\n\s+if: steps\.xctest-impact\.outputs\.run != 'false'/,
  );
  expect(workflow).toContain('if [ "$SELECTED" = \'true\' ] && [ "$OUTCOME" = \'skipped\' ]');
});

test('macOS clean-install proof follows live UI replay', () => {
  // Ordered by what each step runs, not by its title: the clean-install proof must not fire
  // before the replay that can raise local-network permission UI, and a step renamed for scope
  // reasons is not a sequencing regression.
  const workflow = fs.readFileSync(
    path.join(repoRoot, '.github/actions/smoke-macos/action.yml'),
    'utf8',
  );
  const replay = workflowStepIndex(workflow, (step) => step.with?.gate === 'replay-macos');
  const proof = workflowStepIndex(
    workflow,
    (step) => step.run?.includes('--verify-snapshot-bridge-preparation') ?? false,
  );
  expect(replay).toBeGreaterThan(-1);
  expect(proof).toBeGreaterThan(replay);
  expect(workflow).toContain('node --experimental-strip-types scripts/apple-ci-impact.ts bridge');
  expect(workflow).toContain("steps.bridge-impact.outputs.run != 'false'");
});

test('native runner and golden-table changes run XCTest; TypeScript runtime changes use live E2E', () => {
  for (const file of [
    'apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests.swift',
    'apple/snapshot-presentation/Sources/Presenter.swift',
    'packages/apple-runner/src/runner-icon.ts',
    'contracts/fixtures/scroll-gesture.json',
    '.github/workflows/apple.yml',
    'scripts/apple-ci-impact.ts',
  ]) {
    expect(selectIosXctests('pull_request', [file]).run, file).toBe(true);
  }
  for (const file of [
    'packages/platform-apple/src/snapshot-source/cache.ts',
    'packages/apple-runner/src/__tests__/runner-icon.test.ts',
    'apple/fold-helper/fold-helper.c',
    'test/integration/ios-simulator-e2e/live-runner.ts',
  ]) {
    expect(selectIosXctests('pull_request', [file]), file).toMatchObject({ run: false });
  }
});

test('pushes and uncertain diffs keep the full XCTest selection', () => {
  expect(selectIosXctests('push', ['src/index.ts']).run).toBe(true);
  expect(selectIosXctests('pull_request', null).run).toBe(true);
  expect(selectIosXctests('pull_request', []).run).toBe(true);
  expect(selectIosXctests('pull_request', ['src/index.ts', 'package.json']).run).toBe(true);
});

test('bridge proof runs for its owning sources and uncertain tooling changes', () => {
  for (const file of [
    'apple/snapshot-bridge/Bridge.c',
    'apple/fold-helper/Helper.c',
    'apple/new-native-module/Source.m',
    'packages/platform-apple/src/snapshot-source/native-runtime.ts',
    'packages/platform-apple/src/foldable/fold-helper-cache.ts',
    'packages/platform-apple/src/new-module/runtime.ts',
    'scripts/check-package.ts',
    '.github/workflows/apple.yml',
  ]) {
    expect(selectAppleBridgeProof([file]).run, file).toBe(true);
  }
  expect(selectAppleBridgeProof(['src/index.ts']).run).toBe(false);
  expect(selectAppleBridgeProof(null).run).toBe(true);
  expect(selectAppleBridgeProof([]).run).toBe(true);
});

test('a shallow PR merge still yields a known change set for all Apple selectors', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apple-ci-impact-'));
  const source = path.join(root, 'source');
  const shallow = path.join(root, 'shallow');
  fs.mkdirSync(source);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    git(source, 'init', '-q', '-b', 'main');
    git(source, 'config', 'user.email', 'test@example.com');
    git(source, 'config', 'user.name', 'Test');
    git(source, 'commit', '--allow-empty', '-qm', 'base');
    const base = git(source, 'rev-parse', 'HEAD');
    git(source, 'checkout', '-qb', 'feature');
    fs.mkdirSync(path.join(source, 'src'));
    fs.writeFileSync(path.join(source, 'src', 'feature.ts'), 'export const feature = true;\n');
    git(source, 'add', '.');
    git(source, 'commit', '-qm', 'feature');
    git(source, 'checkout', '-q', 'main');
    git(source, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature');
    git(root, 'clone', '-q', '--depth=1', '--branch', 'main', `file://${source}`, shallow);
    git(shallow, 'fetch', '-q', 'origin', base, '--depth=1');
    expect(git(shallow, 'rev-parse', '--is-shallow-repository')).toBe('true');
    const select = (target: string) =>
      execFileSync(
        process.execPath,
        ['--experimental-strip-types', path.join(repoRoot, 'scripts/apple-ci-impact.ts'), target],
        {
          cwd: shallow,
          encoding: 'utf8',
          env: {
            ...process.env,
            BASE_SHA: base,
            GITHUB_EVENT_NAME: 'pull_request',
          },
        },
      );
    expect(select('xctest')).toContain('skip;');
    expect(select('bridge')).toContain('skip;');
    expect(select('smoke')).toContain('run; replay-ios input changed: src/feature.ts');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// None of these needs a booted simulator, so they overlap as one parallel group and the phase
// pays the slowest instead of all three. The readiness barrier stays inside the phase: overlapping
// the boot must never let a step reach a simulator that is still starting.
test('device-free iOS setup overlaps as one group and readiness stays mandatory before XCTest', () => {
  const group = appleJob().steps.find((step) => step.parallel !== undefined)!;
  const members = group.parallel!;
  expect(members.map((step) => step.uses)).toEqual([
    './.github/actions/boot-ios-test-simulator',
    './.github/actions/setup-apple-runner-build',
    './.github/actions/setup-fixture-app',
  ]);
  expect(
    members.find((step) => step.uses === './.github/actions/boot-ios-test-simulator')!.with?.[
      'wait-for-boot'
    ],
  ).toBe('false');

  const document = parse(
    fs.readFileSync(path.join(repoRoot, '.github/actions/smoke-ios-run/action.yml'), 'utf8'),
  ) as { runs: { steps: AppleStep[] } };
  const steps = document.runs.steps;
  expect(steps.some((step) => step.uses === './.github/actions/boot-ios-test-simulator')).toBe(
    false,
  );
  expect(steps.some((step) => step.uses === './.github/actions/setup-fixture-app')).toBe(false);
  const wait = steps.findIndex((step) => step.run?.includes('scripts/wait-for-ios-simulator.sh'));
  const tests = steps.findIndex((step) => step.id === 'ios-xctest');
  expect(wait).toBeGreaterThanOrEqual(0);
  expect(tests).toBeGreaterThan(wait);
  expect(steps[wait]!.run).toContain('inputs.simulator-udid');
  expect(steps[wait]!.run).toContain('inputs.boot-timeout-seconds');
  expect(steps[wait]!.if).toBeUndefined();
  expect(steps[wait]!['continue-on-error']).not.toBe(true);
});

// The group's outputs cross into the phase as inputs, and a setup step that failed would leave the
// phase running on empty paths: `!cancelled()` does not see a sibling's failure. The canary moved
// out of the phase too, so a host that cannot hand focus to Finder must stop the phase here.
test('the iOS phase requires every hoisted setup step to have succeeded', () => {
  const ios = appleJob().steps.find((step) => step.id === 'ios')!;
  expect(ios.with).toEqual(
    expect.objectContaining({
      'simulator-udid': '${{ steps.ios-simulator.outputs.simulator-udid }}',
      'boot-timeout-seconds': '${{ steps.ios-simulator.outputs.boot-timeout-seconds }}',
      'fixture-app-path': '${{ steps.fixture-app.outputs.app-path }}',
      'fixture-app-id': '${{ steps.fixture-app.outputs.app-id }}',
      'fixture-source': '${{ steps.fixture-app.outputs.source }}',
    }),
  );
  for (const member of ['host-focus-canary', 'ios-simulator', 'ios-runner-build', 'fixture-app']) {
    expect(ios.if).toContain(`steps.${member}.outcome == 'success'`);
  }
});

// Each hoisted step can now fail where the phase reads as skipped, so the host diagnostic still has
// to fire for all of them.
test('a failed iOS setup step still captures the host diagnostic', () => {
  const diagnose = appleJob().steps.find(
    (step) => step.name === 'Diagnose the Apple host after a phase failure',
  )!;
  for (const member of [
    'ios',
    'macos',
    'macos-runner-build',
    'macos-sources',
    'ios-cleanup',
    'host-focus-canary',
    'ios-simulator',
    'ios-runner-build',
    'fixture-app',
  ]) {
    expect(diagnose.if).toContain(`steps.${member}.outcome == 'failure'`);
  }
});

function simulatorBootFixture(mode: 'ready' | 'failed' | 'stalled') {
  const directory = mkdtempForTestSync('ios-boot-wait-');
  const calls = path.join(directory, 'calls.ndjson');
  fs.writeFileSync(
    path.join(directory, 'xcrun'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify(args) + '\\n');
if (args.includes('list')) console.log(JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [{ udid: 'owned-ios', name: 'iPhone 17 Pro', isAvailable: true, state: 'Shutdown' }] } }));
if (args.includes('bootstatus')) {
  if (process.env.FIXTURE_BOOT_MODE === 'failed') process.exit(7);
  if (process.env.FIXTURE_BOOT_MODE === 'stalled') setInterval(() => {}, 1000);
}
`,
    { mode: 0o755 },
  );
  if (mode === 'stalled')
    fs.writeFileSync(
      path.join(directory, 'perl'),
      `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify(['alarm', ...process.argv.slice(2)]) + '\\n');
process.exit(142);
`,
      { mode: 0o755 },
    );
  return {
    directory,
    env: {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      FIXTURE_CALLS: calls,
      FIXTURE_BOOT_MODE: mode,
    },
    calls: () =>
      fs.existsSync(calls)
        ? fs
            .readFileSync(calls, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string[])
        : [],
  };
}

function bootActionRun(waitForBoot?: string, mode: 'ready' | 'failed' = 'ready') {
  const fixture = simulatorBootFixture(mode);
  const doc = parse(
    fs.readFileSync(
      path.join(repoRoot, '.github/actions/boot-ios-test-simulator/action.yml'),
      'utf8',
    ),
  ) as { inputs: Record<string, { default?: string }>; runs: { steps: AppleStep[] } };
  const inputs = {
    'runtime-version': '26.2',
    'preferred-device-name': 'iPhone 17 Pro',
    'boot-timeout-seconds': '2',
  };
  const script = doc.runs.steps[0]!.run!.replaceAll(
    /\$\{\{ inputs\.([\w-]+) \}\}/g,
    (_whole, key: keyof typeof inputs) => inputs[key],
  );
  const result = spawnSync('/bin/bash', ['-c', script], {
    cwd: repoRoot,
    env: {
      ...fixture.env,
      WAIT_FOR_BOOT: waitForBoot ?? doc.inputs['wait-for-boot']!.default,
      GITHUB_OUTPUT: path.join(fixture.directory, 'outputs'),
    },
    encoding: 'utf8',
    timeout: 10_000,
  });
  return { result, calls: fixture.calls() };
}

test('deferred boot starts the selected simulator without waiting on its readiness', () => {
  const { result, calls } = bootActionRun('false', 'failed');
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(calls).toContainEqual(['simctl', 'boot', 'owned-ios']);
  expect(calls.some((args) => args.includes('bootstatus'))).toBe(false);
});

test('existing boot action callers still wait and propagate a bootstatus failure', () => {
  const { result, calls } = bootActionRun(undefined, 'failed');
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(7);
  expect(calls).toContainEqual(['simctl', 'bootstatus', 'owned-ios', '-b']);
});

test('invalid deferred-boot policy fails before changing simulator state', () => {
  const { result, calls } = bootActionRun('unexpected');
  expect(result.status).toBe(1);
  expect(calls).toEqual([]);
});

test.each([
  ['ready', '2', 0],
  ['failed', '2', 7],
  ['stalled', '1', 1],
  ['ready', '0', 1],
] as const)(
  'deferred readiness barrier keeps native outcome and deadline: %s, %s seconds',
  (mode, timeout, expected) => {
    const fixture = simulatorBootFixture(mode);
    const result = spawnSync(
      '/bin/bash',
      [path.join(repoRoot, 'scripts/wait-for-ios-simulator.sh'), 'owned-ios', timeout],
      { env: fixture.env, encoding: 'utf8', timeout: 5000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(expected);
    if (mode === 'stalled')
      expect(result.stderr).toContain('Timed out waiting 1s for simulator owned-ios');
    if (timeout === '0') expect(fixture.calls()).toEqual([]);
    else if (mode === 'stalled')
      expect(fixture.calls()).toContainEqual([
        'alarm',
        '-e',
        'alarm shift; exec @ARGV',
        timeout,
        'xcrun',
        'simctl',
        'bootstatus',
        'owned-ios',
        '-b',
      ]);
    else expect(fixture.calls()).toContainEqual(['simctl', 'bootstatus', 'owned-ios', '-b']);
  },
);

test('the manual comparison isolates its three jobs and cleans partial grants before host teardown', () => {
  const manual = parse(
    fs.readFileSync(path.join(repoRoot, '.github/workflows/replays-manual.yml'), 'utf8'),
  );
  expect(manual.on.workflow_dispatch.inputs['compare-ios-smoke'].default).toBe(false);
  expect(manual.jobs['compare-ios-smoke']).toEqual({
    if: 'inputs.compare-ios-smoke',
    uses: './.github/workflows/apple.yml',
  });
  for (const id of ['manual-android', 'manual-ios']) {
    expect(manual.jobs[id].if).toBe('${{ !inputs.compare-ios-smoke }}');
  }
  const steps = runnableSteps(appleJob().steps);
  const release = steps.find((step) => step.run?.includes('ios-slim.mjs release'))!;
  expect(release.if).toBe("always() && env.IOS_SLIM_WORKERS != '0'");
  expect(release['continue-on-error']).not.toBe(true);
  expect(steps.indexOf(release)).toBeGreaterThan(steps.findIndex((step) => step.id === 'ios'));
  expect(steps.indexOf(release)).toBeLessThan(steps.findIndex((step) => step.id === 'ios-cleanup'));
});
