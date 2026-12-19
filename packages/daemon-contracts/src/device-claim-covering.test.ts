// #5129: the coverage a caller runs under without taking a claim of its own. A transient
// command is covered by any listed session's open claim; an `open` that borrows reads the same
// record through findCoveringOpenSessionClaim, which never hands out a release token.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'vitest';
import * as hostProcess from '@agent-device/host-kit/process';
import { mkdtempForTestSync, pinOwnProcessStartTime } from '@agent-device/test-kit';
import {
  abandonDeviceClaim,
  acquireDeviceClaim as acquireProductionDeviceClaim,
  acquireTransientDeviceClaim,
  findCoveringOpenSessionClaim,
  inspectDeviceClaims,
} from './device-claims.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';

pinOwnProcessStartTime(hostProcess);

const roots: string[] = [];

const emulator: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

function useClaimsRoot(): string {
  const root = mkdtempForTestSync('agent-device-claim-covering-');
  roots.push(root);
  process.env.AGENT_DEVICE_CLAIMS_DIR = root;
  return root;
}

async function seedOpenClaim(session: string, stateDir: string, workspace = '/worktrees/current') {
  const held = await acquireProductionDeviceClaim({
    env: process.env,
    device: emulator,
    session,
    workspace,
    stateDir,
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained', reason: 'test-no-recovery' }),
  });
  assert.equal(held.status, 'acquired');
  if (held.status !== 'acquired') throw new Error('Fixture claim was refused');
  return held.ownership;
}

afterEach(() => {
  delete process.env.AGENT_DEVICE_CLAIMS_DIR;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test('a transient command is covered by the open claim of any listed session', async () => {
  const stateDir = useClaimsRoot();
  const ownership = await seedOpenClaim('outer-parent', stateDir);

  // The attempt session and its parent are both listed: the parent's claim covers, and the
  // command takes and releases nothing.
  const result = await acquireTransientDeviceClaim({
    device: emulator,
    command: 'install',
    coveredBySessions: ['outer-parent:test:suite-1:1-flow:attempt-1', 'outer-parent'],
    coveredClaimIsOwnedByRequest: () => true,
    workspace: '/worktrees/current',
    stateDir,
    env: process.env,
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained', reason: 'test' }),
  });
  assert.equal(result.status, 'covered-by-owned-claim');
  assert.deepEqual(
    inspectDeviceClaims({}, process.env).map((entry) => entry.claim?.ownerToken),
    [ownership.ownerToken],
  );
});

test('a transient command is still covered by its own session claim when a parent is listed', async () => {
  const stateDir = useClaimsRoot();
  await seedOpenClaim('attempt-session', stateDir);

  const result = await acquireTransientDeviceClaim({
    device: emulator,
    command: 'install',
    coveredBySessions: ['attempt-session', 'some-parent'],
    coveredClaimIsOwnedByRequest: () => true,
    workspace: '/worktrees/current',
    stateDir,
    env: process.env,
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained', reason: 'test' }),
  });
  assert.equal(result.status, 'covered-by-owned-claim');
});

test('a listed session that does not hold the claim covers nothing', async () => {
  const stateDir = useClaimsRoot();
  await seedOpenClaim('outer-parent', stateDir);

  const result = await acquireTransientDeviceClaim({
    device: emulator,
    command: 'install',
    coveredBySessions: ['unrelated'],
    coveredClaimIsOwnedByRequest: () => true,
    workspace: '/worktrees/current',
    stateDir,
    env: process.env,
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained', reason: 'test' }),
  });
  assert.equal(result.status, 'conflict');
});

test('findCoveringOpenSessionClaim reads the listed parent claim without a release token', async () => {
  const stateDir = useClaimsRoot();
  const ownership = await seedOpenClaim('outer-parent', stateDir);

  const found = findCoveringOpenSessionClaim({
    device: emulator,
    coveredSessions: ['outer-parent'],
    coveredClaimIsOwnedByRequest: () => true,
    stateDir,
    env: process.env,
  });
  assert.equal(found?.ownerToken, ownership.ownerToken);
  assert.equal(found?.session, 'outer-parent');
  // Reading changed nothing: the record is untouched and still the parent's.
  assert.deepEqual(
    inspectDeviceClaims({}, process.env).map((entry) => entry.claim?.ownerToken),
    [ownership.ownerToken],
  );
});

test('findCoveringOpenSessionClaim refuses an unlisted, empty, or foreign record', async () => {
  const stateDir = useClaimsRoot();
  await seedOpenClaim('outer-parent', stateDir);
  const other: DeviceInfo = { ...emulator, id: 'emulator-5556', name: 'Other' };
  const read = (params: {
    device?: DeviceInfo;
    coveredSessions: readonly string[];
    env?: Parameters<typeof findCoveringOpenSessionClaim>[0]['env'];
    stateDir?: string;
  }) =>
    findCoveringOpenSessionClaim({
      device: params.device ?? emulator,
      coveredSessions: params.coveredSessions,
      coveredClaimIsOwnedByRequest: () => true,
      stateDir: params.stateDir ?? stateDir,
      env: params.env ?? process.env,
    });

  // The parent is not among the covered sessions.
  assert.equal(read({ coveredSessions: ['another-session'] }), undefined);
  // The record comes from another state dir: no live daemon of this one stands behind it.
  assert.equal(read({ coveredSessions: ['outer-parent'], stateDir: '/foreign-state' }), undefined);
  // An empty store holds nothing to borrow.
  const emptyRoot = mkdtempForTestSync('agent-device-claim-covering-empty-');
  roots.push(emptyRoot);
  assert.equal(
    read({ coveredSessions: ['outer-parent'], env: { AGENT_DEVICE_CLAIMS_DIR: emptyRoot } }),
    undefined,
  );
  // An abandoned claim holds the device for nobody, so it covers nobody.
  const abandoned = await acquireProductionDeviceClaim({
    env: process.env,
    device: other,
    session: 'outer-parent',
    workspace: '/worktrees/current',
    stateDir,
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained', reason: 'test' }),
  });
  if (abandoned.status !== 'acquired') throw new Error('Fixture claim was refused');
  assert.equal(await abandonDeviceClaim(abandoned.ownership, process.env), 'abandoned');
  assert.equal(read({ device: other, coveredSessions: ['outer-parent'] }), undefined);
});

test('findCoveringOpenSessionClaim defers the workspace decision to the caller', async () => {
  const stateDir = useClaimsRoot();
  await seedOpenClaim('outer-parent', stateDir, '/worktrees/victim');

  assert.equal(
    findCoveringOpenSessionClaim({
      device: emulator,
      coveredSessions: ['outer-parent'],
      coveredClaimIsOwnedByRequest: (claim) => claim.workspace === '/worktrees/victim',
      stateDir,
      env: process.env,
    })?.session,
    'outer-parent',
  );
  assert.equal(
    findCoveringOpenSessionClaim({
      device: emulator,
      coveredSessions: ['outer-parent'],
      coveredClaimIsOwnedByRequest: () => false,
      stateDir,
      env: process.env,
    }),
    undefined,
  );
});
