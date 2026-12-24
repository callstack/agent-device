// #5129: the coverage a caller runs under without taking a claim of its own. A transient
// command is covered by any listed session's open claim; an `open` that borrows reads the same
// record through findCoveringOpenSessionClaim, which never hands out a release token.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, test } from 'vitest';
import * as hostProcess from '@agent-device/host-kit/process';
import { mkdtempForTestSync, pinOwnProcessStartTime } from '@agent-device/test-kit';
import {
  abandonDeviceClaim,
  acquireDeviceClaim as acquireProductionDeviceClaim,
  acquireTransientDeviceClaim,
  findCoveringOpenSessionClaim,
  inspectDeviceClaims,
  type DeviceClaimSessionOwnership,
} from './device-claims.ts';
import { inspectDeviceClaimAdmission } from './device-claim-admission.ts';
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

test('findCoveringOpenSessionClaim reads the parent ownership it matches without a release token', async () => {
  const stateDir = useClaimsRoot();
  const ownership = await seedOpenClaim('outer-parent', stateDir);

  const found = findCoveringOpenSessionClaim({
    device: emulator,
    parentSession: 'outer-parent',
    parentOwnership: ownership,
    coveredClaimIsOwnedByRequest: () => true,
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

test('findCoveringOpenSessionClaim refuses a changed-token, empty, or abandoned record', async () => {
  const stateDir = useClaimsRoot();
  const ownership = await seedOpenClaim('outer-parent', stateDir);

  // The record's token no longer matches the parent's ownership: the record changed underneath.
  assert.equal(
    findCoveringOpenSessionClaim({
      device: emulator,
      parentSession: 'outer-parent',
      parentOwnership: { ...ownership, ownerToken: 'a-different-token' },
      coveredClaimIsOwnedByRequest: () => true,
      env: process.env,
    }),
    undefined,
  );
  // An empty store holds nothing to borrow.
  const emptyRoot = mkdtempForTestSync('agent-device-claim-covering-empty-');
  roots.push(emptyRoot);
  assert.equal(
    findCoveringOpenSessionClaim({
      device: emulator,
      parentSession: 'outer-parent',
      parentOwnership: ownership,
      coveredClaimIsOwnedByRequest: () => true,
      env: { AGENT_DEVICE_CLAIMS_DIR: emptyRoot },
    }),
    undefined,
  );
  // An abandoned claim holds the device for nobody, so it covers nobody.
  const other: DeviceInfo = { ...emulator, id: 'emulator-5556', name: 'Other' };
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
  assert.equal(
    findCoveringOpenSessionClaim({
      device: other,
      parentSession: 'outer-parent',
      parentOwnership: abandoned.ownership,
      coveredClaimIsOwnedByRequest: () => true,
      env: process.env,
    }),
    undefined,
  );
});

test('findCoveringOpenSessionClaim refuses a record whose session is not the captured parent', async () => {
  const stateDir = useClaimsRoot();
  const ownership = await seedOpenClaim('outer-parent', stateDir);

  // The record keeps the parent's exact ownership but names a different session: session
  // addresses are copyable (#3345), so matching ownership alone never authorizes the borrow.
  const entry = inspectDeviceClaims({}, process.env).find(
    (candidate) => candidate.claim?.device.id === emulator.id,
  );
  assert.ok(entry?.filePath !== undefined);
  const record = JSON.parse(fs.readFileSync(entry.filePath, 'utf8')) as { session: string };
  record.session = 'impostor-session';
  fs.writeFileSync(entry.filePath, JSON.stringify(record));

  assert.equal(
    findCoveringOpenSessionClaim({
      device: emulator,
      parentSession: 'outer-parent',
      parentOwnership: ownership,
      coveredClaimIsOwnedByRequest: () => true,
      env: process.env,
    }),
    undefined,
  );
});

test('findCoveringOpenSessionClaim defers the workspace decision to the caller', async () => {
  const stateDir = useClaimsRoot();
  const ownership = await seedOpenClaim('outer-parent', stateDir, '/worktrees/victim');

  assert.equal(
    findCoveringOpenSessionClaim({
      device: emulator,
      parentSession: 'outer-parent',
      parentOwnership: ownership,
      coveredClaimIsOwnedByRequest: (claim) => claim.workspace === '/worktrees/victim',
      env: process.env,
    })?.session,
    'outer-parent',
  );
  assert.equal(
    findCoveringOpenSessionClaim({
      device: emulator,
      parentSession: 'outer-parent',
      parentOwnership: ownership,
      coveredClaimIsOwnedByRequest: () => false,
      env: process.env,
    }),
    undefined,
  );
});

// #5129: the bounded preflight (an `install` step inside a `.ad` attempt) inspects under the same
// parent proof acquisition uses, so it covers the verified parent's claim instead of refusing it.
test('the bounded preflight inspection covers the verified parent claim, not just the attempt session', async () => {
  const stateDir = useClaimsRoot();
  const ownership = await seedOpenClaim('outer-parent', stateDir);
  const attempt = 'outer-parent:test:suite-1:1-flow:attempt-1';
  const admission = (resolveOwnership: () => DeviceClaimSessionOwnership | undefined) =>
    inspectDeviceClaimAdmission({
      device: emulator,
      command: 'install',
      session: attempt,
      workspace: '/worktrees/current',
      stateDir,
      env: process.env,
      coveredClaimIsOwnedByRequest: () => true,
      attemptParent: { parentSession: 'outer-parent', resolveOwnership },
    });

  // The live parent claim covers the attempt's bounded install step.
  assert.equal((await admission(() => ownership)).status, 'admitted');
  // A parent ownership that does not match the record does not cover; the live claim refuses.
  assert.equal(
    (await admission(() => ({ ...ownership, ownerToken: 'a-different-token' }))).status,
    'refused',
  );
  // A retired parent resolves to no ownership at check time: its retained record covers nothing.
  assert.equal((await admission(() => undefined)).status, 'refused');
});
