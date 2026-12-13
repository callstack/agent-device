// #3531: a scoped iOS projection can drop the TabBar that proves a button is a tab. The engine
// proves ownership on the complete acquisition, so the surviving item keeps the same kind and the
// same carried `roleContext` as the unscoped capture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import type { IosSnapshotAcquisition } from '@agent-device/contracts/ios-snapshot';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { createIosSnapshotRequest, deriveIosCaptureHint } from '../ios-snapshot-planning.ts';
import { publishIosSnapshot } from './engine.ts';

type ScopedRoleCase = {
  id: string;
  nodes: RawSnapshotNode[];
  expectedKinds: string[];
  expectedTabOwners: (string | null)[];
  scoped: { scope: string; expectedKinds: string[]; expectedTabOwners: (string | null)[] };
};

const scopedCases = (
  JSON.parse(
    fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        '../../../../contracts/fixtures/snapshot-role-vocabulary.json',
      ),
      'utf8',
    ),
  ) as { cases: (ScopedRoleCase | { scoped?: undefined })[] }
).cases.filter((testCase): testCase is ScopedRoleCase => testCase.scoped !== undefined);

const VIEWPORT = { x: 0, y: 0, width: 390, height: 844 };

function withDepths(nodes: readonly RawSnapshotNode[]): RawSnapshotNode[] {
  const depthByIndex = new Map<number, number>();
  return nodes.map((node) => {
    const depth = node.parentIndex === undefined ? 0 : depthByIndex.get(node.parentIndex)! + 1;
    depthByIndex.set(node.index, depth);
    return { ...node, depth, rect: VIEWPORT };
  });
}

function publishRaw(nodes: readonly RawSnapshotNode[], scope: string | null) {
  return publish(nodes, { projection: 'raw', scope });
}

function publish(
  nodes: readonly RawSnapshotNode[],
  input: Parameters<typeof createIosSnapshotRequest>[0],
) {
  const request = createIosSnapshotRequest(input);
  const acquisition: IosSnapshotAcquisition = {
    producer: 'simulator-ax-bridge',
    intent: 'full',
    hint: { ...deriveIosCaptureHint(request), acquisitionIntent: 'full' },
    nodes: withDepths(nodes),
    truncated: false,
    viewport: { kind: 'reported', rect: VIEWPORT },
    lineage: { targetId: 'role-context-target', generation: 'role-context-generation' },
    residue: [],
  };
  return publishIosSnapshot({ stage: 'acquired', acquisition }, request).payload.nodes;
}

test.each(scopedCases)('$id keeps tab identity when the scope drops its owner', (testCase) => {
  const full = publishRaw(testCase.nodes, null);
  assert.deepEqual(
    full.map((node) => node.kind),
    testCase.expectedKinds,
  );
  assert.deepEqual(
    full.map((node) => node.roleContext?.tabOwner ?? null),
    testCase.expectedTabOwners,
  );

  const scoped = publishRaw(testCase.nodes, testCase.scoped.scope);
  assert.deepEqual(
    scoped.map((node) => node.kind),
    testCase.scoped.expectedKinds,
  );
  assert.deepEqual(
    scoped.map((node) => node.roleContext?.tabOwner ?? null),
    testCase.scoped.expectedTabOwners,
  );
});

test('the golden table carries scoped projection cases', () => {
  assert.ok(scopedCases.length >= 2);
});

const PROJECTIONS = [
  { projection: 'regular' },
  { projection: 'regular', interactiveOnly: true },
  { projection: 'raw', interactiveOnly: true },
] as const;

test.each(scopedCases)(
  '$id: every projection publishes the raw capture kind and tab owner, scoped or not',
  (testCase) => {
    const identity = (node: { type?: string; label?: string }) => `${node.type}|${node.label}`;
    const raw = new Map(
      publishRaw(testCase.nodes, null).map((node) => [
        identity(node),
        [node.kind, node.roleContext?.tabOwner ?? null],
      ]),
    );
    for (const input of PROJECTIONS) {
      for (const scope of [null, testCase.scoped.scope]) {
        const published = publish(testCase.nodes, { ...input, scope });
        const label = `${JSON.stringify(input)} scope=${scope}`;
        assert.ok(
          published.some((node) => node.kind === 'tab'),
          `${label} keeps a tab item`,
        );
        for (const node of published) {
          assert.deepEqual(
            [node.kind, node.roleContext?.tabOwner ?? null],
            raw.get(identity(node)),
            `${label}: ${identity(node)}`,
          );
        }
      }
    }
  },
);
