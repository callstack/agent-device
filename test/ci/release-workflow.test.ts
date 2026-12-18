import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const source = fs.readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8');

type Job = {
  'cache-mode'?: string;
  'runs-on'?: string;
  environment?: string;
  needs?: string | string[];
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  steps?: Array<{
    id?: string;
    name?: string;
    if?: string;
    run?: string;
    uses?: string;
    with?: Record<string, string | boolean>;
  }>;
  uses?: string;
};
const workflow = parse(source) as {
  permissions: unknown;
  jobs: Record<string, Job>;
  on: { schedule: Array<{ cron: string }> };
  concurrency: { group: string };
};

// npm trusts release.yml in the npm-publish environment, so whichever job can mint an id-token
// can publish. Only the publisher and the MCP Registry call (its own OIDC login) may.
test('only the npm publisher and the MCP Registry call can mint an id-token', () => {
  expect(workflow.permissions).toEqual({});
  const minting = Object.entries(workflow.jobs)
    .filter(([, job]) => job.permissions?.['id-token'] === 'write')
    .map(([name]) => name);
  expect(minting.sort()).toEqual(['mcp-registry', 'publish']);
  expect(workflow.jobs['mcp-registry']?.uses).toBe('./.github/workflows/publish-mcp-registry.yml');
  expect(workflow.jobs.publish?.environment).toBe('npm-publish');
});

/** The secret names a job references, wherever in the job they appear. */
const secretsOf = (job: Job) => [
  ...new Set(
    [...JSON.stringify(job).matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(([, name]) => name),
  ),
];

test('the publisher authenticates through OIDC alone', () => {
  expect(source).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
  // No secret reaches the publisher. Only the helper signer reads the keystore, and only in the
  // protected `release` environment that PR dry runs never enter. The site's deploy hook is read
  // only by the redeploy job after a stable release.
  expect(secretsOf(workflow.jobs.publish ?? {})).toEqual([]);
  expect(workflow.jobs['sign-helpers']?.environment).toBe(
    "${{ needs.plan.outputs.mode != 'dry-run' && 'release' || '' }}",
  );
  const withSecrets = Object.entries(workflow.jobs)
    .map(([name, job]) => [name, secretsOf(job)] as const)
    .filter(([, names]) => names.length > 0);
  expect(withSecrets).toEqual([
    ['sign-helpers', ['ANDROID_HELPER_KEYSTORE_BASE64', 'ANDROID_HELPER_KEYSTORE_PASSWORD']],
    ['redeploy-site', ['VERCEL_SITE_DEPLOY_HOOK']],
    ['mark-released', ['RELEASE_PUSH_DEPLOY_KEY']],
  ]);
  const setupNode = workflow.jobs.publish?.steps?.find((step) =>
    step.uses?.startsWith('actions/setup-node@'),
  );
  expect(setupNode?.with).not.toHaveProperty('registry-url');
});

test('the Android signing rehearsal validates version changes without release credentials', () => {
  const declaration = fs.readFileSync(
    path.join(repoRoot, '.github/workflows/android-helper-signing-rehearsal.yml'),
    'utf8',
  );
  const rehearsal = parse(declaration) as {
    on: { pull_request: { paths: string[] } };
    permissions: unknown;
    jobs: Record<string, Job>;
  };
  expect(Object.keys(rehearsal.on)).toEqual(['pull_request']);
  expect(rehearsal.on.pull_request.paths).toContain('package.json');
  expect(rehearsal.permissions).toEqual({});
  for (const job of Object.values(rehearsal.jobs)) {
    expect(job.environment).toBeUndefined();
    expect(job.permissions?.contents).toBe('read');
    expect(Object.values(job.permissions ?? {}).every((level) => level === 'read')).toBe(true);
    expect(secretsOf(job)).toEqual([]);
  }

  for (const name of ['package-helpers']) {
    const download = rehearsal.jobs[name]?.steps?.find((step) =>
      step.uses?.startsWith('actions/download-artifact@'),
    );
    expect(download?.with?.['artifact-ids']).toBeDefined();
    expect(download?.with?.['merge-multiple']).toBe(true);
  }
  expect(rehearsal.jobs['sign-helpers']?.needs).toBe('compile-helpers');
  expect(rehearsal.jobs['package-helpers']?.needs).toEqual(['compile-helpers', 'sign-helpers']);
});

// The deploy key bypasses the branch ruleset on main, so its job runs no repository code: it
// checks out main, validates the patch from the unprivileged job, and pushes.
test('the release push key reaches only a job that runs no repository code', () => {
  const job = workflow.jobs['mark-released'];
  expect(job?.environment).toBe('release');
  expect(job?.needs).toEqual(['plan', 'prepare-next-version']);
  const steps = job?.steps ?? [];
  expect(steps.filter((step) => step.uses?.startsWith('./'))).toEqual([]);
  expect(JSON.stringify(steps)).not.toMatch(/pnpm|scripts\//);
  // An ID download without merge-multiple nests the file under the artifact name.
  const download = steps.find((step) => step.uses?.startsWith('actions/download-artifact@'));
  expect(download?.with?.['merge-multiple']).toBe(true);
  expect(secretsOf(workflow.jobs['prepare-next-version'] ?? {})).toEqual([]);
});

const readWorkflow = (file: string) =>
  parse(fs.readFileSync(path.join(repoRoot, '.github/workflows', file), 'utf8')) as {
    jobs: Record<string, Job>;
  };

// Planned-source code runs in the compile and package jobs, which hold no secret or environment.
// Each signer runs only the workflow commit's sparse checkout. It fetches the compiler's artifact
// packed, by ID, and never through actions/download-artifact, which extracts without a path
// containment check. Planned-source code can change APK bytes but cannot read the key.
test.each([
  ['release.yml', 'sign-helpers', ['compile-helpers', 'build', 'android-snapshot-helper'], true],
  [
    'release-android-snapshot-helper.yml',
    'sign-helper',
    ['compile-helper', 'publish-android-snapshot-helper'],
    true,
  ],
  [
    'android-helper-signing-rehearsal.yml',
    'sign-helpers',
    ['compile-helpers', 'package-helpers'],
    false,
  ],
])(
  '%s: %s is the only signer and runs workflow-commit code',
  (file, signerName, unkeyed, holdsKeystore) => {
    const { jobs } = readWorkflow(file);
    for (const name of unkeyed) {
      expect(jobs[name]?.environment).toBeUndefined();
      expect(secretsOf(jobs[name] ?? {})).toEqual([]);
    }
    const keyed = Object.entries(jobs)
      .filter(([, job]) =>
        secretsOf(job).some((secret) => secret?.startsWith('ANDROID_HELPER_KEYSTORE')),
      )
      .map(([name]) => name);
    expect(keyed).toEqual(holdsKeystore ? [signerName] : []);
    const steps = jobs[signerName]?.steps ?? [];
    const checkouts = steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]?.with?.ref).toMatch(/^\$\{\{ (github|job)\.workflow_sha \}\}$/);
    const sparse = String(checkouts[0]?.with?.['sparse-checkout'] ?? '')
      .trim()
      .split('\n');
    for (const step of steps.filter((entry) => entry.uses?.startsWith('./'))) {
      expect(sparse).toContain(`${step.uses?.slice(2)}/action.yml`);
    }
    for (const step of steps) {
      expect(step.uses ?? '').not.toMatch(/^actions\/(cache|download-artifact)@/);
      expect(step.run ?? '').not.toMatch(/\bpnpm\b|\bnpm (ci|install)\b/);
      if (step.uses?.startsWith('actions/setup-node@')) {
        expect(step.with?.['package-manager-cache']).toBe(false);
        expect(step.with?.cache).toBeUndefined();
      }
    }
    const fetch = steps.find((step) => step.name === 'Fetch unsigned helpers');
    expect(fetch?.run).toContain('/zip');
  },
);

// A called workflow's jobs can never get more than its caller grants. GitHub rejects the whole run
// at startup when a nested job asks for more, so a dry run shows no job at all.
const LEVELS = ['none', 'read', 'write'];
test.each(
  Object.entries(workflow.jobs)
    .filter(([, job]) => job.uses?.startsWith('./.github/workflows/'))
    .map(([name, job]) => [name, job] as const),
)('%s grants every permission its called workflow needs', (_name, caller) => {
  const called = readWorkflow(caller.uses!.slice('./.github/workflows/'.length)) as ReturnType<
    typeof readWorkflow
  > & { permissions?: Record<string, string> };
  const granted = caller.permissions ?? {};
  const requests = [
    called.permissions ?? {},
    ...Object.values(called.jobs).map((job) => job.permissions ?? {}),
  ];
  for (const request of requests) {
    for (const [scope, level] of Object.entries(request)) {
      expect(LEVELS.indexOf(granted[scope] ?? 'none'), scope).toBeGreaterThanOrEqual(
        LEVELS.indexOf(level),
      );
    }
  }
});

test('the release build packages the signer output by artifact ID', () => {
  const buildDownload = workflow.jobs.build?.steps?.find((step) =>
    step.uses?.startsWith('actions/download-artifact@'),
  );
  expect(buildDownload?.with?.['artifact-ids']).toBe(
    '${{ needs.sign-helpers.outputs.artifact_id }}',
  );
  expect(workflow.jobs.build?.env?.AGENT_DEVICE_ANDROID_HELPER_RELEASE).toBe('1');
});

// A rerun can be dispatched from any branch, so both source checkouts follow the requested tag.
test('the snapshot helper rerun builds and packages the requested tag', () => {
  const { jobs } = readWorkflow('release-android-snapshot-helper.yml');
  const sourceRef = (name: string) =>
    jobs[name]?.steps?.find((step) => step.name === 'Checkout')?.with?.ref;
  expect(sourceRef('compile-helper')).toBe('refs/tags/${{ inputs.release_tag }}');
  expect(sourceRef('publish-android-snapshot-helper')).toBe(
    '${{ needs.compile-helper.outputs.commit }}',
  );
});

// A called workflow's jobs get no environment secret unless the caller passes secrets, so the stable
// release publishes the snapshot helper that its own signer signed instead of signing it again.
test.each([
  ['release.yml', 'android-snapshot-helper', 'sign-helpers'],
  ['release-android-snapshot-helper.yml', 'publish-android-snapshot-helper', 'sign-helper'],
])('%s: %s publishes the %s output', (file, publisherName, signerName) => {
  const publisher = readWorkflow(file).jobs[publisherName];
  expect(publisher?.uses).toBeUndefined();
  expect(publisher?.needs).toContain(signerName);
  const publish = publisher?.steps?.find((step) =>
    step.uses?.endsWith('/.github/actions/publish-android-snapshot-helper'),
  );
  expect(publish?.with?.['artifact-id']).toBe(`\${{ needs.${signerName}.outputs.artifact_id }}`);
  expect(publish?.with?.certificate).toBe(`\${{ needs.${signerName}.outputs.certificate }}`);
});

test('the snapshot helper rerun compiles without an Actions cache token', () => {
  const { jobs } = readWorkflow('release-android-snapshot-helper.yml');
  expect(jobs['compile-helper']?.['cache-mode']).toBe('none');
});

const PLANNED_COMMIT_REF = /^\$\{\{\s*needs\.plan\.outputs\.commit\s*\}\}$/;
const RELEASE_SOURCE_BUILDERS = ['build', 'compile-apple-runners', 'compile-helpers'];

test('only the source builders and Android asset publisher check out the planned commit', () => {
  const jobs: string[] = [];
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const planned = job.steps?.filter(
      (step) =>
        step.uses?.includes('/checkout@') && PLANNED_COMMIT_REF.test(String(step.with?.ref)),
    );
    if (!planned?.length) continue;
    jobs.push(name);
    for (const checkout of planned) {
      expect(checkout.with?.['persist-credentials'], name).toBe(false);
    }
  }
  expect(jobs.sort()).toEqual([...RELEASE_SOURCE_BUILDERS, 'android-snapshot-helper'].sort());
  expect(workflow.jobs['android-snapshot-helper']?.permissions).toEqual({ contents: 'write' });
});

test.each(RELEASE_SOURCE_BUILDERS)(
  '%s builds the planned commit with read-only access and no secrets or Actions cache',
  (name) => {
    const job = workflow.jobs[name]!;
    const checkout = job.steps?.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.ref).toMatch(PLANNED_COMMIT_REF);
    expect(job['cache-mode']).toBe('none');
    expect(job.permissions).toEqual({ contents: 'read' });
    expect(job.environment).toBeUndefined();
    expect(secretsOf(job)).toEqual([]);
  },
);

test('release publication follows the build and the Apple runner compile', () => {
  expect(workflow.jobs.build?.needs).toEqual(['plan', 'sign-helpers']);
  expect(workflow.jobs['compile-apple-runners']?.needs).toBe('plan');
  expect(workflow.jobs.publish?.needs).toEqual(['plan', 'build', 'compile-apple-runners']);
});

// Build and the Apple runner compile run scripts from the planned source, which can be the 0.22
// branch, while this release.yml comes from main. They may call only package scripts that every
// supported source branch declares. A new name here first has to land on each of those branches.
const CROSS_BRANCH_PACKAGE_SCRIPTS = ['release:prepare', 'package:xcuitest'];

test('planned-source jobs call only package scripts every source branch declares', () => {
  const pnpmScripts = (job: string) =>
    (workflow.jobs[job]?.steps ?? []).flatMap((step) =>
      [...(step.run ?? '').matchAll(/\bpnpm (?:run )?([\w:-]+)/g)].map(([, name]) => name),
    );
  expect(pnpmScripts('build')).toEqual(['release:prepare']);
  expect(pnpmScripts('compile-apple-runners')).toEqual(['package:xcuitest']);
  for (const name of [...pnpmScripts('build'), ...pnpmScripts('compile-apple-runners')]) {
    expect(CROSS_BRANCH_PACKAGE_SCRIPTS).toContain(name);
  }
});

// On main the two jobs split what `build:package` compiles, so a release still compiles the Apple
// runner and builds every package.
test('main splits the package build between Build and the Apple runner compile', () => {
  const scripts = (
    JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    }
  ).scripts;
  for (const name of CROSS_BRANCH_PACKAGE_SCRIPTS) expect(scripts[name]).toBeTruthy();
  const prepare = scripts['release:prepare']!.split(' && ');
  expect(prepare).not.toContain('pnpm package:xcuitest');
  for (const step of scripts['build:package']!.split(' && ')) {
    if (step !== 'pnpm package:xcuitest') expect(prepare).toContain(step);
  }
});

test.each(['build', 'compile-apple-runners'])(
  '%s uses a GitHub-hosted Mac and restores no dependency cache',
  (name) => {
    const job = workflow.jobs[name]!;
    expect(job['runs-on']).toBe('macos-26');
    const setup = job.steps?.find((step) => step.uses === './.github/actions/setup-node-pnpm');
    expect(setup?.with?.['cache-store']).toBe('false');
  },
);

test('the site redeploy waits on the npm document the site build reads', () => {
  const site = fs.readFileSync(
    path.join(repoRoot, 'website/src/pages/.well-known/mcp.json.ts'),
    'utf8',
  );
  expect(site).toContain("'https://registry.npmjs.org/agent-device/latest'");
  const wait = workflow.jobs['redeploy-site']?.steps?.find((step) =>
    step.name?.startsWith('Wait for npm'),
  );
  expect(wait?.run).toContain('https://registry.npmjs.org/agent-device/latest');
});

test('the artifact identity uses the planned commit while the publisher stays trusted', () => {
  const build = workflow.jobs.build?.steps ?? [];
  const upload = build.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  expect(upload?.with?.name).toBe('npm-packages-${{ needs.plan.outputs.commit }}');
  const publisher = workflow.jobs.publish?.steps ?? [];
  expect(
    publisher.find((step) => step.uses?.startsWith('useblacksmith/checkout@'))?.with?.ref,
  ).toBe('${{ github.workflow_sha }}');
  expect(
    publisher.find((step) => step.uses?.startsWith('actions/download-artifact@'))?.with?.name,
  ).toBe(upload?.with?.name);
});

test('the version stamping entrypoint is pinned to the workflow commit', () => {
  const entrypoint = workflow.jobs.build?.steps?.find(
    (step) => step.with?.path === '.release-tools',
  );
  expect(entrypoint?.with?.ref).toBe('${{ github.workflow_sha }}');
});

test('both nightly schedules keep separate concurrency groups for cron and manual selection', () => {
  expect(workflow.on.schedule.map((entry) => entry.cron)).toEqual(
    expect.arrayContaining(['23 1 * * *', '53 1 * * *']),
  );
  expect(workflow.concurrency.group).toContain(
    "(github.event.schedule == '53 1 * * *' || inputs.source_branch == '0.22') && 'release-nightly-0.22'",
  );
  expect(workflow.concurrency.group).toContain("|| 'release-nightly'");
});

test('the internal nightly signs the planned source and every package before npm publication', () => {
  const publisher = workflow.jobs.publish;
  const steps = publisher?.steps ?? [];
  const binding = steps.find((step) => step.id === 'source-attestation');
  expect(binding).toBeDefined();
  expect(binding?.if).toBe("needs.plan.outputs.dist_tag == 'nightly-0.22'");
  expect(binding?.uses).toMatch(/^actions\/attest@[a-f0-9]{40}$/);
  expect(binding?.with?.['subject-path']).toBe('${{ runner.temp }}/npm-packages/*.tgz');
  expect(binding?.with?.['create-storage-record']).toBe('false');
  expect(binding?.with?.['predicate-type']).toBe(
    'https://agent-device.dev/attestations/release-source/v1',
  );
  const predicate = JSON.parse(String(binding?.with?.predicate ?? '{}'));
  expect(predicate.source).toEqual({
    repository: '${{ github.server_url }}/${{ github.repository }}',
    ref: 'refs/heads/0.22',
    commit: '${{ needs.plan.outputs.commit }}',
  });
  expect(predicate.workflowCommit).toBe('${{ github.workflow_sha }}');
  expect(predicate.version).toBe('${{ needs.plan.outputs.version }}');
  expect(publisher?.permissions?.attestations).toBe('write');
  const writers = Object.entries(workflow.jobs)
    .filter(([, job]) => job.permissions?.attestations === 'write')
    .map(([name]) => name);
  expect(writers).toEqual(['publish']);
  expect(steps.indexOf(binding!)).toBeLessThan(steps.findIndex((step) => step.name === 'Publish'));
});

test('both fixed nightly source branches receive push CI', () => {
  const ci = parse(fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8'));
  expect(ci.on.push.branches).toEqual(['main', '0.22']);
});

test('only an isolated main push builds reusable companion packages', () => {
  const producer = parse(
    fs.readFileSync(path.join(repoRoot, '.github/workflows/release-companions.yml'), 'utf8'),
  );
  expect(producer.on).toEqual({ push: { branches: ['main'] } });
  expect(producer.permissions).toEqual({ contents: 'read' });
  expect(Object.keys(producer.jobs)).toEqual(['pack']);
  const pack: Job = producer.jobs.pack;
  expect(pack.permissions).toBeUndefined();
  expect(pack['runs-on']).toBe('ubuntu-latest');
  expect(pack['cache-mode']).toBe('none');
  expect(
    pack.steps?.find((step) => step.uses === './.github/actions/setup-node-pnpm')?.with?.[
      'cache-store'
    ],
  ).toBe('false');
  expect(secretsOf(pack)).toEqual([]);
  expect(pack.steps?.map((step) => step.run).join('\n')).toContain(
    'node scripts/release-workspace.mjs companions',
  );
  expect(
    pack.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact@'))?.with?.path,
  ).toBe('.tmp/release/*.tgz');
  const relay = workflow.jobs.plan?.steps?.find((step) => step.id === 'relay');
  expect(relay?.with?.['retention-days']).toBe(30);
  const commands = workflow.jobs.build!.steps!.map((step) => step.run).join('\n');
  expect(commands).toMatch(
    /shasum -a 256 -c -[\s\S]+RELEASE_COMPANIONS_ZIP=[\s\S]+pnpm release:prepare/,
  );
});
