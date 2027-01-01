import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { test } from 'vitest';
import {
  isVersionOnlyCommit,
  planRelease,
  type ReleasePlan,
  repositorySetupGaps,
} from '../release-plan.mjs';

const MAIN = 'a'.repeat(40);
const NIGHTLY_COMMIT = 'b'.repeat(40);
const PLANNER_TIME = '2026-10-11T12:00:00.000Z';

function skipReason(plan: ReleasePlan): string {
  assert.equal(plan.mode, 'skip');
  return plan.reason;
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    event: 'schedule',
    ref: 'refs/heads/main',
    sha: MAIN,
    rootVersion: '0.21.25-dev',
    today: '20261011',
    runNumber: '42',
    tags: new Map([
      ['v0.21.24', 'c'.repeat(40)],
      ['nightly/v0.21.25-nightly.20261010.41', NIGHTLY_COMMIT],
    ]),
    latestStable: '0.21.24',
    ciConclusion: 'success',
    onMain: undefined,
    ...overrides,
  };
}

test('a pull request builds a nightly-shaped version and publishes nothing', () => {
  assert.deepEqual(planRelease(run({ event: 'pull_request', ref: 'refs/pull/7/merge' })), {
    mode: 'dry-run',
    version: '0.21.25-nightly.20261011.42',
  });
});

test('a scheduled nightly publishes main once its CI passed', () => {
  assert.deepEqual(planRelease(run()), {
    mode: 'nightly',
    version: '0.21.25-nightly.20261011.42',
    distTag: 'nightly',
    commit: MAIN,
  });
});

test('a scheduled nightly waits for new commits and green CI', () => {
  assert.match(skipReason(planRelease(run({ sha: NIGHTLY_COMMIT }))), /already ships/);
  assert.match(skipReason(planRelease(run({ ciConclusion: 'failure' }))), /is failure/);
});

test('a dispatched nightly republishes the shipped HEAD but still requires green CI', () => {
  const dispatched = run({ event: 'workflow_dispatch', sha: NIGHTLY_COMMIT });
  assert.equal(planRelease(dispatched).mode, 'nightly');
  assert.throws(() => planRelease({ ...dispatched, ciConclusion: 'failure' }), /CI on .* failure/);
});

test('a nightly refuses a main whose -dev version trails the published release', () => {
  assert.throws(() => planRelease(run({ latestStable: '0.21.25' })), /not ahead of the published/);
});

test('a stable tag publishes its own commit once it is on main and its CI passed', () => {
  const stable = run({ event: 'workflow_dispatch', ref: 'refs/tags/v0.21.25', onMain: true });
  assert.deepEqual(planRelease(stable), {
    mode: 'stable',
    version: '0.21.25',
    distTag: 'latest',
    commit: MAIN,
    previousTag: 'v0.21.24',
  });
  assert.equal(planRelease({ ...stable, latestStable: '0.21.25' }).mode, 'stable');
  assert.throws(() => planRelease({ ...stable, latestStable: '0.21.26' }), /older than/);
  assert.throws(() => planRelease({ ...stable, onMain: false }), /not on main/);
  assert.throws(
    () => planRelease({ ...stable, ciConclusion: 'in_progress' }),
    /run Release on v0\.21\.25/,
  );
  assert.throws(() => planRelease({ ...stable, ref: 'refs/tags/v0.21.25-rc.1' }), /vX\.Y\.Z tag/);
});

test('releases refuse to run from any other branch', () => {
  assert.throws(() => planRelease(run({ ref: 'refs/heads/feature' })), /main or a vX\.Y\.Z tag/);
});

test("the workflow's -dev bump stands on its parent's CI, and nothing else does", () => {
  const bump = {
    parents: [{ sha: MAIN }],
    files: [
      {
        filename: 'package.json',
        patch: '@@ -2 +2 @@\n-  "version": "0.21.25",\n+  "version": "0.21.26-dev",',
      },
      {
        filename: 'packages/proxy/package.json',
        patch: '-  "version": "0.21.25",\n+  "version": "0.21.26-dev",',
      },
      {
        filename: 'server.json',
        patch: '-      "version": "0.21.25"\n+      "version": "0.21.26-dev"',
      },
    ],
  };
  assert.equal(isVersionOnlyCommit(bump), true);
  const dependency = {
    ...bump,
    files: [
      { filename: 'package.json', patch: '-    "undici": "7.29.0",\n+    "undici": "8.0.0",' },
    ],
  };
  assert.equal(isVersionOnlyCommit(dependency), false);
  const source = { ...bump, files: [...bump.files, { filename: 'src/index.ts', patch: '+x' }] };
  assert.equal(isVersionOnlyCommit(source), false);
  assert.equal(
    isVersionOnlyCommit({ ...bump, parents: [{ sha: MAIN }, { sha: NIGHTLY_COMMIT }] }),
    false,
  );
  assert.equal(isVersionOnlyCommit({ ...bump, files: [] }), false);
});

function protectedRuleset() {
  return {
    enforcement: 'active',
    conditions: { ref_name: { include: ['refs/tags/v*'] } },
    rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }],
  };
}

function protectedSetup() {
  return {
    npmPublish: { deployment_branch_policy: { custom_branch_policies: true } },
    npmPublishPolicies: [
      { name: 'main', type: 'branch' },
      { name: 'v*', type: 'tag' },
    ],
    tagRulesets: [protectedRuleset()],
  };
}

test('publishing needs the protections GitHub enforces, not this script', () => {
  assert.deepEqual(repositorySetupGaps(protectedSetup()), []);
  assert.equal(
    repositorySetupGaps({
      npmPublish: null,
      npmPublishPolicies: [],
      tagRulesets: [],
    }).length,
    2,
  );
});

test('each missing protection is named on its own', () => {
  const setup = protectedSetup();
  const anyBranch = {
    ...setup,
    npmPublishPolicies: [...setup.npmPublishPolicies, { name: '*', type: 'branch' }],
  };
  assert.match(repositorySetupGaps(anyBranch).join(), /npm-publish environment/);
  const evaluating = {
    ...setup,
    tagRulesets: [{ ...protectedRuleset(), enforcement: 'evaluate' }],
  };
  assert.match(repositorySetupGaps(evaluating).join(), /tag ruleset/);
  const anyBranchToggle = {
    ...setup,
    npmPublish: { deployment_branch_policy: { custom_branch_policies: false } },
  };
  assert.match(repositorySetupGaps(anyBranchToggle).join(), /npm-publish environment/);
  const excluding = {
    ...setup,
    tagRulesets: [
      {
        ...protectedRuleset(),
        conditions: { ref_name: { include: ['refs/tags/v*'], exclude: ['refs/tags/v9*'] } },
      },
    ],
  };
  assert.match(repositorySetupGaps(excluding).join(), /tag ruleset/);
  const writerBypass = {
    ...setup,
    tagRulesets: [
      { ...protectedRuleset(), bypass_actors: [{ actor_type: 'RepositoryRole', actor_id: 4 }] },
    ],
  };
  assert.match(repositorySetupGaps(writerBypass).join(), /tag ruleset/);
  const adminBypass = {
    ...setup,
    tagRulesets: [
      { ...protectedRuleset(), bypass_actors: [{ actor_type: 'RepositoryRole', actor_id: 5 }] },
    ],
  };
  assert.deepEqual(repositorySetupGaps(adminBypass), []);
  const creatable = {
    ...setup,
    tagRulesets: [{ ...protectedRuleset(), rules: [{ type: 'deletion' }] }],
  };
  assert.match(repositorySetupGaps(creatable).join(), /tag ruleset/);
});

test('a schedule respects the published npm day without a Git tag', () => {
  const input = run({ tags: new Map(), latestNightly: '0.21.25-nightly.20261011.41' });
  assert.equal(planRelease(input).mode, 'skip');
  assert.equal(planRelease({ ...input, event: 'workflow_dispatch' }).mode, 'nightly');
  assert.throws(
    () => planRelease({ ...input, event: 'workflow_dispatch', ciConclusion: 'failure' }),
    /CI on/,
  );
  assert.equal(
    planRelease({ ...input, latestNightly: '0.21.25-nightly.20261010.41' }).mode,
    'nightly',
  );
});

function runPlanner(
  options: {
    fresh?: boolean;
    producer?: Record<string, unknown>;
    artifact?: Record<string, unknown>;
    event?: 'schedule' | 'workflow_dispatch';
    ref?: string;
    ci?: string;
    ciSha?: string;
    ciEvent?: string;
    publishedNightly?: string;
  } = {},
) {
  const root = mkdtempForTestSync('release-plan-');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '0.21.38-dev' }));
  fs.writeFileSync(path.join(bin, 'git'), '#!/usr/bin/env node\n', { mode: 0o755 });
  const responses = {
    [`/repos/owner/repo/actions/workflows/release-companions.yml/runs?head_sha=${MAIN}&event=push&branch=main&per_page=1`]:
      {
        workflow_runs: [
          {
            id: 7,
            run_attempt: 2,
            head_sha: MAIN,
            head_branch: 'main',
            event: 'push',
            path: '.github/workflows/release-companions.yml',
            status: 'completed',
            conclusion: 'success',
            repository: { id: 3 },
            head_repository: { id: 3 },
            ...options.producer,
          },
        ],
      },
    '/repos/owner/repo/actions/runs/7/artifacts?name=companions-0.21.38-2': {
      total_count: 1,
      artifacts: [
        {
          id: 13,
          name: 'companions-0.21.38-2',
          workflow_run: { id: 7, head_sha: MAIN },
          expired: false,
          digest: 'sha256:' + 'a'.repeat(64),
          ...options.artifact,
        },
      ],
    },
    [`/repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${MAIN}&event=push&branch=main&per_page=1`]:
      {
        workflow_runs: [
          {
            head_sha: options.ciSha ?? MAIN,
            event: options.ciEvent ?? 'push',
            head_branch: 'main',
            status: options.ci === 'pending' ? 'in_progress' : 'completed',
            conclusion: options.ci ?? 'success',
          },
        ],
      },
    [`/repos/owner/repo/commits/${MAIN}`]: { parents: [], files: [] },
    [`/repos/owner/repo/actions/workflows/ci.yml/runs?head_sha=${MAIN}&event=push&per_page=1`]: {
      workflow_runs: [
        {
          head_sha: MAIN,
          event: 'push',
          head_branch: 'main',
          status: 'completed',
          conclusion: 'success',
        },
      ],
    },
    [`/repos/owner/repo/compare/main...${MAIN}`]: { status: 'identical' },
    '/agent-device/latest': { version: '0.21.37' },
    '/agent-device/nightly': options.publishedNightly
      ? { version: options.publishedNightly }
      : null,
    '/repos/owner/repo/rulesets?targets=tag': [{ id: 1 }],
    '/repos/owner/repo/rulesets/1': protectedRuleset(),
    '/repos/owner/repo/environments/npm-publish': protectedSetup().npmPublish,
    '/repos/owner/repo/environments/npm-publish/deployment-branch-policies': {
      branch_policies: protectedSetup().npmPublishPolicies,
    },
  };
  const requests = path.join(root, 'requests.jsonl');
  const mock = path.join(root, 'fetch.mjs');
  fs.writeFileSync(
    mock,
    `import fs from 'node:fs';
const NativeDate = Date;
const now = NativeDate.parse(${JSON.stringify(PLANNER_TIME)});
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
};
const responses = ${JSON.stringify(responses)};
globalThis.fetch = async (url) => {
  const parsed = new URL(url);
  const key = parsed.pathname + parsed.search;
  fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify(key) + '\\n');
  if (!(key in responses)) throw new Error('Unexpected request ' + key);
  return { ok: responses[key] !== null, status: responses[key] === null ? 404 : 200, json: async () => responses[key] };
};
globalThis.setTimeout = (callback) => { callback(); return 0; };
`,
  );
  const output = path.join(root, 'output');
  const result = spawnSync(
    process.execPath,
    ['--import', mock, path.resolve(import.meta.dirname, '../release-plan.mjs')],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        GITHUB_EVENT_NAME: options.event ?? 'schedule',
        GITHUB_REF: options.ref ?? 'refs/heads/main',
        GITHUB_SHA: MAIN,
        GITHUB_RUN_NUMBER: '42',
        GITHUB_API_URL: 'https://api.github.test',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_REPOSITORY_ID: '3',
        FRESH_PACKAGES: String(options.fresh === true),
        GITHUB_TOKEN: 'fixture',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: path.join(root, 'summary'),
      },
    },
  );
  return {
    ...result,
    output: fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '',
    requests: fs.existsSync(requests)
      ? fs
          .readFileSync(requests, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [],
  };
}

for (const options of [
  { ci: 'failure' },
  { ci: 'cancelled' },
  { ci: 'pending' },
  { ciSha: NIGHTLY_COMMIT },
  { ciEvent: 'pull_request' },
]) {
  test(`the scheduled entrypoint fails closed for CI ${JSON.stringify(options)}`, () => {
    const result = runPlanner(options);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.output, /mode=skip/);
    assert.doesNotMatch(result.output, /dist_tag=nightly/);
  });
}

test('a manual run from another branch fails before API calls', () => {
  const result = runPlanner({ event: 'workflow_dispatch', ref: 'refs/heads/0.22' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main or a vX\.Y\.Z tag/);
  assert.deepEqual(result.requests, []);
});

test('the schedule, manual nightly and stable retry keep their channels and source', () => {
  for (const options of [
    {},
    { event: 'workflow_dispatch' },
    { event: 'workflow_dispatch', ref: 'refs/tags/v0.21.38' },
  ] as const) {
    const result = runPlanner(options);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.output, new RegExp(`commit=${MAIN}`));
    if ('ref' in options) {
      assert.match(result.output, /dist_tag=latest/);
    } else {
      assert.match(result.output, /dist_tag=nightly\n/);
      assert.match(result.output, /nightly_tag=nightly\/v0\.21\.38-nightly\.20261011\.42\n/);
    }
  }
});

test('the scheduled entrypoint deduplicates from its npm channel before any publish', () => {
  const publishedNightly = '0.21.38-nightly.20261011.41';
  const result = runPlanner({ publishedNightly });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /mode=skip/);
  assert.doesNotMatch(result.output, /dist_tag=nightly/);
  assert.ok(result.requests.includes('/agent-device/nightly'));
  const manual = runPlanner({ event: 'workflow_dispatch', publishedNightly });
  assert.equal(manual.status, 0, manual.stderr);
  assert.match(manual.output, /mode=nightly/);
  assert.ok(!manual.requests.includes('/agent-device/nightly'));
});

test('stable uses only the successful main attempt at the tagged commit', () => {
  const result = runPlanner({ event: 'workflow_dispatch', ref: 'refs/tags/v0.21.38' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /companion_id=13\n/);
  assert.match(result.output, /companion_digest=sha256:a{64}\n/);
});

test.each([
  { producer: { head_repository: { id: 4 } } },
  { producer: { repository: { id: 4 } } },
  { producer: { head_sha: NIGHTLY_COMMIT } },
  { artifact: { workflow_run: { id: 8, head_sha: MAIN } } },
  { artifact: { name: 'companions-0.21.38-1' } },
  { artifact: { digest: null } },
])('stable rejects inconsistent package metadata %j', (options) => {
  const invalid = runPlanner({ event: 'workflow_dispatch', ref: 'refs/tags/v0.21.38', ...options });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /main package/);
});

test.each([
  { producer: { status: 'in_progress' } },
  { artifact: { expired: true } },
  { ref: 'refs/tags/v0.21.39' },
  { fresh: true },
])('stable packs from source for %j', (options) => {
  const result = runPlanner({ event: 'workflow_dispatch', ref: 'refs/tags/v0.21.38', ...options });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /companion_id=\n/);
  if (options.fresh || options.ref)
    assert.ok(!result.requests.some((request) => request.includes('release-companions.yml')));
});
