import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test, vi } from 'vitest';
import {
  abandonDeviceClaim,
  acquireDeviceClaim,
  acquireTransientDeviceClaim,
  inspectDeviceClaimAcquisition,
} from './device-claims.ts';
import { readDeviceClaimEntry } from './device-claim-inspection.ts';
import { resolveDeviceClaimPath } from './device-claim-paths.ts';
import { hostAppDevice, webSessionDevice, type DeviceInfo } from '@agent-device/kernel/device';
import {
  mkdtempForTestSync,
  pinOwnProcessStartTime,
  STALE_LIFETIME_TOKEN,
} from '@agent-device/test-kit';
import * as hostProcess from '@agent-device/host-kit/process';

pinOwnProcessStartTime(hostProcess);

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AGENT_DEVICE_CLAIMS_DIR;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function useClaimsRoot(): string {
  const root = mkdtempForTestSync('agent-device-claims-host-scan-');
  roots.push(root);
  process.env.AGENT_DEVICE_CLAIMS_DIR = root;
  return root;
}

const mac: DeviceInfo = {
  platform: 'apple',
  appleOs: 'macos',
  id: 'host-macos-local',
  name: 'Host Mac',
  kind: 'device',
  target: 'desktop',
  booted: true,
};
const browser: DeviceInfo = {
  platform: 'web',
  id: 'agent-browser-chrome',
  name: 'Agent Browser Chrome',
  kind: 'device',
  target: 'desktop',
  booted: true,
};
const unrelated: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

const FOREIGN_OWNERS = {
  live: { ownerPid: process.ppid, ownerStartTime: null, classification: 'live' },
  dead: { ownerPid: 999_999_999, ownerStartTime: null, classification: 'owner-process-dead' },
  reused: {
    ownerPid: process.pid,
    ownerStartTime: STALE_LIFETIME_TOKEN,
    classification: 'owner-process-reused',
  },
} as const;

function acquisition(device: DeviceInfo, stateDir: string, session = 'owner') {
  return {
    device,
    command: 'open',
    session,
    coveredBySessions: [session],
    coveredClaimIsOwnedByRequest: () => true,
    workspace: '/worktrees/owner',
    stateDir,
    env: process.env,
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained' as const, reason: 'retained' }),
  };
}

async function claim(device: DeviceInfo, stateDir: string, session = 'owner') {
  const result = await acquireDeviceClaim(acquisition(device, stateDir, session));
  if (result.status !== 'acquired') throw new Error('seed failed');
  return result.ownership;
}

/** A claim of `device` taken by another daemon, as the refusal it causes must report it. */
async function seedForeignClaim(
  root: string,
  device: DeviceInfo,
  holder: keyof typeof FOREIGN_OWNERS,
) {
  const stateDir = path.join(root, `foreign-${holder}`);
  fs.mkdirSync(stateDir, { recursive: true });
  const { deviceKey } = await claim(device, stateDir, 'foreign');
  const file = resolveDeviceClaimPath(deviceKey, process.env);
  const { classification, ...owner } = FOREIGN_OWNERS[holder];
  const stored = readDeviceClaimEntry(file)!.claim!;
  fs.writeFileSync(file, JSON.stringify({ ...stored, ...owner }));
  return {
    fileName: path.basename(file),
    filePath: file,
    deviceKey,
    claim: { ...stored, ...owner },
    classification,
  };
}

function countSnapshots() {
  const sync = vi.spyOn(hostProcess, 'readHostProcessIdentityObservations');
  const async = vi.spyOn(hostProcess, 'readHostProcessIdentityObservationsAsync');
  sync.mockClear();
  async.mockClear();
  return {
    total: () => sync.mock.calls.length + async.mock.calls.length,
    pids: () => async.mock.calls.map(([pids]) => [...pids].sort()),
  };
}

describe.each([
  ['macOS', mac, (name: string) => hostAppDevice(mac, `com.example.${name}`)],
  ['web', browser, (name: string) => webSessionDevice(browser, { name })],
] as const)('%s host claim scan', (_platform, host, scoped) => {
  test('reopening a held host claim and running its covered command ask about no owner', async () => {
    const root = useClaimsRoot();
    await seedForeignClaim(root, unrelated, 'live');
    const held = await claim(host, root);
    const snapshots = countSnapshots();

    assert.equal((await claim(host, root)).ownerToken, held.ownerToken);
    const preview = await inspectDeviceClaimAcquisition(acquisition(host, root));
    assert.deepEqual(
      preview.map((settlement) => settlement.status),
      ['held'],
    );
    const covered = await acquireTransientDeviceClaim({
      ...acquisition(host, root),
      command: 'install',
    });
    assert.equal(covered.status, 'covered-by-owned-claim');

    assert.equal(snapshots.total(), 0);
  });

  test.each(['open', 'install'])(
    'an uncovered %s over only unrelated and abandoned own claims asks about no owner',
    async (command) => {
      const root = useClaimsRoot();
      await seedForeignClaim(root, unrelated, 'live');
      const abandoned = await claim(scoped('abandoned'), root);
      await abandonDeviceClaim(abandoned, process.env);
      const params = { ...acquisition(host, root), command };
      const snapshots = countSnapshots();

      const preview = await inspectDeviceClaimAcquisition(params);
      assert.deepEqual(
        preview.map((settlement) => settlement.status),
        ['available', 'available'],
      );
      const acquired =
        command === 'open'
          ? await acquireDeviceClaim(params)
          : await acquireTransientDeviceClaim(params);
      assert.equal(acquired.status, 'acquired');
      assert.equal(fs.existsSync(resolveDeviceClaimPath(abandoned.deviceKey, process.env)), false);

      assert.equal(snapshots.total(), 0);
    },
  );

  test.each(['live', 'dead', 'reused'] as const)(
    'a %s foreign claim is judged from one snapshot and refuses with its owner',
    async (holder) => {
      const root = useClaimsRoot();
      const conflict = await seedForeignClaim(root, scoped('foreign'), holder);
      const snapshots = countSnapshots();

      const [preview] = await inspectDeviceClaimAcquisition(acquisition(host, root));
      assert.deepEqual(
        preview,
        holder === 'dead'
          ? { status: 'reconcile', claim: conflict.claim, conflict }
          : { status: 'conflict', conflict },
      );
      assert.equal(snapshots.total(), 1);

      assert.deepEqual(await acquireDeviceClaim(acquisition(host, root)), {
        status: 'conflict',
        conflict,
      });
      assert.equal(snapshots.total(), 2);

      assert.deepEqual(
        await acquireTransientDeviceClaim({ ...acquisition(host, root), command: 'install' }),
        { status: 'conflict', conflict },
      );
      assert.equal(snapshots.total(), 3);
    },
  );

  test.each(['open', 'install'])(
    'a misnamed claim file does not refuse an %s and asks about no owner',
    async (command) => {
      const root = useClaimsRoot();
      const foreign = await seedForeignClaim(root, scoped('foreign'), 'live');
      const misnamed = path.join(root, 'misnamed.json');
      fs.renameSync(resolveDeviceClaimPath(foreign.deviceKey, process.env), misnamed);
      const before = fs.readFileSync(misnamed, 'utf8');
      const params = { ...acquisition(host, root), command };
      const snapshots = countSnapshots();

      const preview = await inspectDeviceClaimAcquisition(params);
      assert.deepEqual(
        preview.map((settlement) => settlement.status),
        ['available'],
      );
      const acquired =
        command === 'open'
          ? await acquireDeviceClaim(params)
          : await acquireTransientDeviceClaim(params);
      assert.equal(acquired.status, 'acquired');
      assert.equal(fs.readFileSync(misnamed, 'utf8'), before);

      assert.equal(snapshots.total(), 0);
    },
  );

  test('a preview reports a claim once, from its canonical file, beside a misnamed copy', async () => {
    const root = useClaimsRoot();
    const conflict = await seedForeignClaim(root, scoped('foreign'), 'live');
    const canonical = resolveDeviceClaimPath(conflict.deviceKey, process.env);
    fs.copyFileSync(canonical, path.join(root, 'misnamed.json'));
    const snapshots = countSnapshots();

    const preview = await inspectDeviceClaimAcquisition(acquisition(host, root));

    assert.deepEqual(
      preview.filter((settlement) => settlement.status !== 'available'),
      [{ status: 'conflict', conflict }],
    );
    assert.equal(snapshots.total(), 1);
  });

  test('a preview judges every owner that decides in one batch', async () => {
    const root = useClaimsRoot();
    const abandoned = await claim(scoped('abandoned'), root);
    await abandonDeviceClaim(abandoned, process.env);
    const live = await seedForeignClaim(root, scoped('live'), 'live');
    const dead = await seedForeignClaim(root, scoped('dead'), 'dead');
    const snapshots = countSnapshots();

    const preview = await inspectDeviceClaimAcquisition(acquisition(host, root));

    assert.deepEqual(snapshots.pids(), [[live.claim.ownerPid, dead.claim.ownerPid].sort()]);
    assert.equal(snapshots.total(), 1);
    assert.deepEqual(preview.map((settlement) => settlement.status).sort(), [
      'available',
      'available',
      'conflict',
      'reconcile',
    ]);
  });
});
