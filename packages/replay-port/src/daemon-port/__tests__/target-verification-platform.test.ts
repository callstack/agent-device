import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SessionAction } from '@agent-device/contracts/session';
import type {
  ReplaySessionObservation,
  ReplaySessionStore,
} from '@agent-device/contracts/replay-backend';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import {
  createAdReplayStepRuntime,
  type ReplayStepContext,
} from '../session-replay-runtime-engine-adapter.ts';
import { resolveTargetVerificationEntry } from '../session-replay-target-verification.ts';

function createSessionStore(device: {
  platform: 'apple';
  appleOs: 'ios' | 'macos';
}): ReplaySessionStore {
  const session = {
    name: 'replay-test',
    device: {
      id: 'sim-1',
      name: device.appleOs === 'ios' ? 'iPhone 17' : 'Mac',
      kind: 'simulator' as const,
      ...device,
    },
    actions: [],
  };
  return {
    get: () => session,
    lookup: () => ({ address: 'local', session }),
    getRuntimeHints: () => undefined,
    ensureSessionDir: () => '/tmp',
    save: () => {},
  } as unknown as ReplaySessionStore;
}

const ABOUT_CELL_NODES: SnapshotNode[] = [
  { index: 0, ref: 'e1', type: 'XCUIElementTypeApplication', depth: 0 },
  {
    index: 1,
    ref: 'e2',
    parentIndex: 0,
    type: 'XCUIElementTypeCell',
    depth: 1,
    rect: { x: 0, y: 100, width: 390, height: 44 },
  },
  {
    index: 2,
    ref: 'e3',
    parentIndex: 1,
    type: 'XCUIElementTypeButton',
    label: 'About',
    depth: 2,
    rect: { x: 16, y: 100, width: 100, height: 44 },
  },
];

test('observeTarget maps internal apple iOS device to public ios platform for descendant labels (#6052)', async () => {
  const sessionStore = createSessionStore({ platform: 'apple', appleOs: 'ios' });
  const action: SessionAction = {
    ts: 1,
    command: 'press',
    positionals: ['role=cell label=About'],
    flags: {},
    targetEvidence: {
      role: 'cell',
      ancestry: [],
      sibling: 0,
      viewportOrder: 0,
      verification: 'verified',
    },
  };

  const entry = resolveTargetVerificationEntry({
    action,
    resolvedAction: action,
    sessionStore,
  });
  assert.equal(entry.kind, 'pre-dispatch');
  if (entry.kind !== 'pre-dispatch') return;
  assert.equal(entry.platform, 'ios');

  const observationStore = {
    get: () => sessionStore.get(),
    bindAuthority: () => ({
      capture: async () => ({
        snapshot: {
          nodes: ABOUT_CELL_NODES,
          snapshotQuality: undefined,
        },
      }),
      store: () => ({
        refsGeneration: 1,
        evidence: { generation: 1 },
      }),
    }),
  } as unknown as ReplaySessionObservation;

  const ctx = {
    sessionStore,
    observationStore,
    resolved: 'test.ad',
    actionLines: [1],
    logPath: '/tmp/test.log',
    sessionName: 'replay-test',
    responseLevel: undefined,
    coordinator: { resumeStamper: {} },
    planActions: [action],
    planDigest: 'digest',
  } as unknown as ReplayStepContext;

  const { runtime } = createAdReplayStepRuntime({
    ctx,
    req: { token: '', session: 'replay-test', command: 'replay', positionals: [], flags: {} },
    artifactPaths: new Set(),
    warnings: [],
    onStep: undefined,
    armSaveScript: () => {},
  });

  const observed = await runtime.observeTarget({
    action,
    index: 0,
    token: 'role=cell label=About',
  });

  assert.equal(observed.state, 'classified');
  if (observed.state !== 'classified') return;
  assert.equal(observed.classification.verified, true);
  if (!observed.classification.verified) return;
  assert.equal(observed.classification.guard.expected.identity.role, 'cell');
  assert.equal(observed.classification.guard.matchCount, 1);
});
