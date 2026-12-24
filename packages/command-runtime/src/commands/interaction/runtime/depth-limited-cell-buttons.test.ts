import assert from 'node:assert/strict';
import { test } from 'vitest';
import { readSnapshotCellButtonIdentifier } from '@agent-device/contracts/capture';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { presentIosSnapshotAcquisition } from '@agent-device/capture-kit/ios-snapshot-runtime';
import { buildSnapshotState } from '@agent-device/capture-kit/snapshot-state';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { createAgentDevice } from '../../../runtime.ts';
import { createMemorySessionStore } from '../../../command-runtime/runtime-factory.ts';
import { ref } from './selector-read-utils.ts';

const screen = { x: 0, y: 0, width: 402, height: 874 };
const rect = { x: 16, y: 755, width: 370, height: 52 };
const root = { index: 0, type: 'Application', rect: screen };
const cell = { index: 1, parentIndex: 0, type: 'Cell', label: 'General', rect, hittable: true };
const wrapper = { index: 2, parentIndex: 1, type: 'Other', rect };
const button = {
  index: 3,
  parentIndex: 2,
  type: 'Button',
  label: 'General',
  rect,
  identifier: 'general',
  hittable: true,
};
const tree = [root, cell, wrapper, button];

function capture(nodes: RawSnapshotNode[], depth = 1, truncated = false) {
  const result = presentIosSnapshotAcquisition(
    {
      stage: 'acquired',
      acquisition: {
        producer: 'simulator-ax-bridge',
        intent: 'full',
        nodes,
        truncated,
        viewport: { kind: 'reported', rect: screen },
        lineage: { targetId: 'simulator' },
        residue: [],
      },
    },
    { depth },
  );
  return buildSnapshotState(result, { snapshotDepth: depth }).nodes;
}

test('a simulator depth cut keeps the nested button private to the capture', () => {
  const nodes = capture(tree);
  const row = nodes.find((node) => node.type === 'Cell');
  assert.ok(row);
  assert.equal(readSnapshotCellButtonIdentifier(nodes, row), button.identifier);
  assert.doesNotMatch(JSON.stringify(nodes), /"general"/);
  assert.equal(readSnapshotCellButtonIdentifier(capture(tree, 1, true), row), undefined);
  assert.equal(readSnapshotCellButtonIdentifier(capture(tree, 5), row), undefined);
});

test('the complete capture must uniquely associate the same-label, same-frame button with the cell', () => {
  for (const nodes of [
    [...tree, { ...cell, index: 4 }],
    [...tree, { ...button, index: 4, identifier: 'second' }],
    [root, cell, wrapper, { ...button, label: 'Other' }],
    [root, cell, wrapper, { ...button, rect: { ...rect, width: 200 } }],
    [root, cell, { ...wrapper, identifier: 'another-control' }, button],
  ]) {
    assert.equal(readSnapshotCellButtonIdentifier(capture(nodes), cell), undefined);
  }
});

test('an observation after ref issuance cannot supply a different button for the same row', async () => {
  const snapshot = {
    nodes: capture([root, cell, wrapper, { ...button, identifier: 'overlay' }]),
    createdAt: Date.now(),
  };
  const frame = { nodes: capture(tree), createdAt: snapshot.createdAt - 1 };
  const identifiers: Array<string | undefined> = [];
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      probeTouchReceiver: async (_context, target) => {
        identifiers.push(target.cellButtonIdentifier);
        return { kind: 'target' };
      },
      tap: async () => ({ ok: true }),
    },
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default', snapshot, refFrameSnapshot: frame }]),
    policy: localCommandPolicy(),
  });
  await device.interactions.press(ref('@e2'), { session: 'default' });
  assert.deepEqual(identifiers, [button.identifier]);
});
