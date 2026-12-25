import assert from 'node:assert/strict';
import { test } from 'vitest';
import { readSnapshotCompleteTree } from '@agent-device/contracts/capture';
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

function capture(nodes: RawSnapshotNode[], depth: number | undefined = 1, truncated = false) {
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

test('a simulator depth cut keeps the complete tree private to the capture', () => {
  const nodes = capture(tree);
  assert.ok(nodes.find((node) => node.type === 'Cell'));
  assert.deepEqual(readSnapshotCompleteTree(nodes), tree);
  assert.doesNotMatch(JSON.stringify(nodes), /"general"/);
  assert.equal(readSnapshotCompleteTree(capture(tree, 1, true)), undefined);
});

test('a complete simulator capture admits only its own row button without publishing the tree', async () => {
  const snapshot = { nodes: capture(tree), createdAt: Date.now() };
  let taps = 0;
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      probeTouchReceiver: async () => ({
        kind: 'other',
        receiver: { identifier: button.identifier, label: button.label, rect },
      }),
      tap: async () => {
        taps++;
        return { ok: true };
      },
    },
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default', snapshot }]),
    policy: localCommandPolicy(),
  });
  const result = await device.interactions.press(ref('@e2'), { session: 'default' });
  assert.equal(taps, 1);
  assert.doesNotMatch(JSON.stringify(result), /"completeTree"|"general"/);
});

test('an observation after ref issuance cannot supply a different button for the same row', async () => {
  const snapshot = {
    nodes: capture([root, cell, wrapper, { ...button, identifier: 'overlay' }]),
    createdAt: Date.now(),
  };
  const frame = { nodes: capture(tree), createdAt: snapshot.createdAt - 1 };
  let taps = 0;
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      probeTouchReceiver: async () => ({
        kind: 'other',
        receiver: { identifier: 'overlay', label: 'General', rect },
      }),
      tap: async () => {
        taps++;
        return { ok: true };
      },
    },
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default', snapshot, refFrameSnapshot: frame }]),
    policy: localCommandPolicy(),
  });
  await assert.rejects(
    device.interactions.press(ref('@e2'), { session: 'default' }),
    (error: unknown) => {
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'target_covered');
      assert.equal(details?.dispatched, 'no');
      return true;
    },
  );
  assert.equal(taps, 0);
});
