import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const workflowDir = path.join(repoRoot, '.github/workflows');

type Step = { uses?: string; parallel?: Step[] };
type Workflow = { jobs?: Record<string, { steps?: Step[] }> };
type Composite = { runs?: { steps?: Step[] } };

// The runner keeps one download directory per owner/repo@ref, so a subpath shares it.
function downloadKey(uses: string): string {
  const [action = '', ref = ''] = uses.split('@');
  return `${action.split('/').slice(0, 2).join('/')}@${ref}`;
}

function nestedRemoteKeys(uses: string | undefined, seen = new Set<string>()): Set<string> {
  const keys = new Set<string>();
  if (!uses?.startsWith('./') || seen.has(uses)) return keys;
  seen.add(uses);
  const composite = parse(
    fs.readFileSync(path.join(repoRoot, uses, 'action.yml'), 'utf8'),
  ) as Composite;
  for (const step of composite.runs?.steps ?? []) {
    if (!step.uses) continue;
    if (step.uses.startsWith('./')) {
      for (const key of nestedRemoteKeys(step.uses, seen)) keys.add(key);
    } else {
      keys.add(downloadKey(step.uses));
    }
  }
  return keys;
}

const groups = fs
  .readdirSync(workflowDir)
  .filter((file) => /\.ya?ml$/.test(file))
  .flatMap((file) => {
    const workflow = parse(fs.readFileSync(path.join(workflowDir, file), 'utf8')) as Workflow;
    return Object.entries(workflow.jobs ?? {}).flatMap(([job, { steps = [] }]) => {
      const topLevel = new Set(
        steps.flatMap((step) =>
          step.uses && !step.uses.startsWith('./') ? [downloadKey(step.uses)] : [],
        ),
      );
      return steps
        .filter((step) => step.parallel)
        .map((step, index) => ({
          name: `${file} ${job} group ${index + 1}`,
          topLevel,
          members: step.parallel!,
        }));
    });
  });

test('the workflows declare parallel groups', () => {
  expect(groups.length).toBeGreaterThan(0);
});

// A local composite prepares its remote actions when its step starts. Two group members that
// prepare the same pin race on its shared directory, so job setup must download it first.
test.each(groups.map((group) => [group.name, group] as const))(
  '%s downloads shared nested action pins at job setup',
  (_name, { topLevel, members }) => {
    const counts = new Map<string, number>();
    for (const member of members) {
      for (const key of nestedRemoteKeys(member.uses)) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const shared = [...counts].filter(([, count]) => count > 1).map(([key]) => key);
    expect(shared.filter((key) => !topLevel.has(key))).toEqual([]);
  },
);
