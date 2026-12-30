import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { SessionAction } from '@agent-device/contracts/session';
import type { ReplaySessionStore } from '@agent-device/contracts/replay-backend';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';
import {
  classifyPreDispatchTarget,
  resolveTargetVerificationEntry,
} from '../session-replay-target-verification.ts';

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

test('resolveTargetVerificationEntry maps internal apple iOS device to public ios platform (#6052)', () => {
  const action: SessionAction = {
    ts: 1,
    command: 'press',
    positionals: ['role=cell label=About'],
    flags: {},
  };
  const entry = resolveTargetVerificationEntry({
    action,
    resolvedAction: action,
    sessionStore: createSessionStore({ platform: 'apple', appleOs: 'ios' }),
  });

  assert.equal(entry.kind, 'pre-dispatch');
  if (entry.kind !== 'pre-dispatch') return;
  assert.equal(entry.platform, 'ios');

  const nodes: SnapshotNode[] = [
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

  const result = classifyPreDispatchTarget({
    recorded: {
      role: 'cell',
      ancestry: [],
      sibling: 0,
      viewportOrder: 0,
      verification: 'verified',
    },
    token: 'role=cell label=About',
    action,
    nodes,
    platform: entry.platform,
  });

  assert.equal(result.verified, true);
  if (!result.verified) return;
  assert.equal(result.guard.expected.identity.role, 'cell');
  assert.equal(result.guard.matchCount, 1);
});
