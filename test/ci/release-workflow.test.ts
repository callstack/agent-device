import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const source = fs.readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8');

type Job = {
  'cache-mode'?: string;
  'runs-on'?: string;
  needs?: string[];
  environment?: string;
  permissions?: Record<string, string>;
  steps?: Array<{
    id?: string;
    name?: string;
    if?: string;
    uses?: string;
    with?: Record<string, string>;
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
const secretsOf = (job: Job) =>
  [...JSON.stringify(job).matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(([, name]) => name);

test('the publisher authenticates through OIDC alone', () => {
  expect(source).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
  // No secret reaches the jobs that build or publish the packages. The one secret in the file
  // is the site's deploy hook, which only the redeploy job after a stable release reads.
  expect(secretsOf(workflow.jobs.publish ?? {})).toEqual([]);
  expect(secretsOf(workflow.jobs.build ?? {})).toEqual([]);
  const withSecrets = Object.entries(workflow.jobs)
    .map(([name, job]) => [name, secretsOf(job)] as const)
    .filter(([, names]) => names.length > 0);
  expect(withSecrets).toEqual([['redeploy-site', ['VERCEL_SITE_DEPLOY_HOOK']]]);
  const setupNode = workflow.jobs.publish?.steps?.find((step) =>
    step.uses?.startsWith('actions/setup-node@'),
  );
  expect(setupNode?.with).not.toHaveProperty('registry-url');
});

test('the build uses a disposable key only for dry runs until isolated release signing exists', () => {
  const steps = workflow.jobs.build?.steps ?? [];
  const refusal = steps.find(
    (step) => step.name === 'Pause nightly and stable release until helper signing is isolated',
  );
  const checkout = steps.find((step) => step.name === 'Checkout');
  expect(refusal?.if).toBe("needs.plan.outputs.mode != 'dry-run'");
  expect(steps.indexOf(refusal!)).toBeLessThan(steps.indexOf(checkout!));
  expect(workflow.jobs.publish?.needs).toEqual(['plan', 'build']);
  const sdk = steps.find((step) => step.uses === './.github/actions/setup-android-sdk');
  expect(sdk?.with?.['ephemeral-helper-signing']).toBe('true');

  const assetWorkflow = parse(
    fs.readFileSync(
      path.join(repoRoot, '.github/workflows/release-android-snapshot-helper.yml'),
      'utf8',
    ),
  ) as { permissions: unknown; jobs: Record<string, Job> };
  expect(assetWorkflow.permissions).toEqual({});
  const assetJob = assetWorkflow.jobs['publish-android-snapshot-helper'];
  expect(assetJob?.steps?.map((step) => step.name)).toEqual([
    'Refuse source checkout with the production signing key',
  ]);
  expect(secretsOf(assetJob ?? {})).toEqual([]);
});

test('the release build uses a GitHub-hosted runner and restores no dependency cache', () => {
  expect(workflow.jobs.build?.['runs-on']).toBe('macos-26');
  expect(workflow.jobs.build?.['cache-mode']).toBe('none');
  const setup = workflow.jobs.build?.steps?.find(
    (step) => step.uses === './.github/actions/setup-node-pnpm',
  );
  expect(setup?.with?.['cache-store']).toBe('false');
});

test('the source checkout and artifact identity use the planned commit while the publisher stays trusted', () => {
  const build = workflow.jobs.build?.steps ?? [];
  const checkout = build.find((step) => step.uses?.startsWith('actions/checkout@'));
  expect(checkout?.with?.ref).toBe('${{ needs.plan.outputs.commit }}');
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
  const predicate = JSON.parse(binding?.with?.predicate ?? '{}');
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
