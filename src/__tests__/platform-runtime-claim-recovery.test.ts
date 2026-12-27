import { appLogResourceStore } from '@agent-device/capture-kit/app-log-durable-resource';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { onTestFinished, test } from 'vitest';
import { startDaemonRuntime } from '@agent-device/daemon';
import { hostAppDevice } from '@agent-device/kernel/device';
import { createDaemonRuntimeDeps } from '../daemon-composition.ts';
import { postToDaemon } from './cli-cloud-attachment-daemon.fixtures.ts';
import * as hostProcess from '@agent-device/host-kit/process';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { runStaleDeviceClaimRelease } from '../platform-runtime-claim-recovery.ts';
import { runCliCapture } from './cli-capture.ts';
import {
  createLiveTestHostEnvironment,
  createTestHostEnvironment,
  MACOS_DEVICE,
  mkdtempForTestSync,
  pinOwnProcessStartTime,
  staleBirthTokenLike,
} from '@agent-device/test-kit';

pinOwnProcessStartTime(hostProcess);

function hashedClaimPath(claimsDir: string, deviceKey: string): string {
  const hash = crypto.createHash('sha256').update(deviceKey).digest('hex');
  return path.join(claimsDir, `${hash}.json`);
}

function writeClaim(
  claimsDir: string,
  params: {
    deviceKey: string;
    id: string;
    name: string;
    session: string;
    ownerPid: number;
    ownerStartTime: string | null;
    stateDir: string;
    abandonedAtMs?: number;
    unleasedLocal?: boolean;
    device?: { family: string; appleOs?: string };
  },
): void {
  fs.writeFileSync(
    hashedClaimPath(claimsDir, params.deviceKey),
    JSON.stringify({
      ...(params.unleasedLocal
        ? { schemaVersion: 3, claimOwnerKind: 'open-session', unleasedLocal: true }
        : { schemaVersion: 1 }),
      deviceKey: params.deviceKey,
      device: {
        family: 'android',
        platform: 'android',
        id: params.id,
        name: params.name,
        kind: 'emulator',
        ...params.device,
      },
      session: params.session,
      workspace: '/worktrees/release-test',
      stateDir: params.stateDir,
      ownerPid: params.ownerPid,
      ownerStartTime: params.ownerStartTime,
      ownerToken: `${params.session}-token`,
      createdAtMs: 1,
      updatedAtMs: 1,
      abandonedAtMs: params.abandonedAtMs,
    }),
  );
}

test('device release requires --stale and explains how live owners are released', async () => {
  const result = await runCliCapture(['device', 'release', '--json']);
  assert.equal(result.calls.length, 0);
  const payload = JSON.parse(result.stdout || result.stderr);
  assert.equal(payload.success, false);
  assert.equal(payload.error.code, 'INVALID_ARGS');
  assert.match(payload.error.message, /pass --stale to confirm/);
});

test('device release --stale settles a provably dead owner daemonlessly and refuses a live one', async () => {
  const claimsDir = mkdtempForTestSync('agent-device-cli-release-');
  const stateDir = mkdtempForTestSync('agent-device-cli-release-state-');
  const owner = readCurrentOwnerIdentity();
  try {
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5554',
      id: 'emulator-5554',
      name: 'Dead Pixel',
      session: 'dead-session',
      ownerPid: 999_999_999,
      ownerStartTime: 'old-start-time',
      stateDir,
    });
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5556',
      id: 'emulator-5556',
      name: 'Live Pixel',
      session: 'live-session',
      ownerPid: owner.pid,
      ownerStartTime: owner.startTime,
      stateDir: process.cwd(),
    });

    const result = await runCliCapture(['device', 'release', '--stale', '--json'], {
      env: { AGENT_DEVICE_CLAIMS_DIR: claimsDir },
    });
    assert.equal(result.calls.length, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.success, true);
    assert.equal(payload.data.released.length, 1);
    assert.equal(payload.data.released[0].session, 'dead-session');
    assert.equal(payload.data.refused.length, 1);
    assert.equal(payload.data.refused[0].session, 'live-session');
    assert.equal(payload.data.refused[0].reason, 'live-owner');
    assert.equal(
      fs.existsSync(hashedClaimPath(claimsDir, 'local:android:none:emulator-5554')),
      false,
    );
    assert.equal(
      fs.existsSync(hashedClaimPath(claimsDir, 'local:android:none:emulator-5556')),
      true,
    );
  } finally {
    fs.rmSync(claimsDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('device status --stale offers the exact release command for reclaimable owners', async () => {
  const claimsDir = mkdtempForTestSync('agent-device-cli-release-');
  try {
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5554',
      id: 'emulator-5554',
      name: 'Dead Pixel',
      session: 'dead-session',
      ownerPid: 999_999_999,
      ownerStartTime: 'old-start-time',
      stateDir: process.cwd(),
    });

    const result = await runCliCapture(['device', 'status', '--stale'], {
      env: { AGENT_DEVICE_CLAIMS_DIR: claimsDir },
    });
    assert.match(
      result.stdout,
      /Release reclaimable owners with: agent-device device release --stale/,
    );
  } finally {
    fs.rmSync(claimsDir, { recursive: true, force: true });
  }
});

test.each([
  [
    'a local caller',
    true,
    /agent-device close --platform android --serial emulator-5554 --session failed-open --state-dir/,
  ],
  [
    'a leased or unrecorded caller',
    false,
    /close cannot release it; stop its daemon: agent-device daemon stop --state-dir/,
  ],
] as const)(
  'device release --stale over a claim abandoned by %s',
  async (_label, unleasedLocal, hint) => {
    const claimsDir = mkdtempForTestSync('agent-device-cli-release-');
    const owner = readCurrentOwnerIdentity();
    try {
      writeClaim(claimsDir, {
        deviceKey: 'local:android:none:emulator-5554',
        id: 'emulator-5554',
        name: 'Abandoned Pixel',
        session: 'failed-open',
        ownerPid: owner.pid,
        ownerStartTime: owner.startTime,
        stateDir: process.cwd(),
        abandonedAtMs: 1,
        unleasedLocal,
      });

      const result = await runCliCapture(['device', 'release', '--stale'], {
        env: { AGENT_DEVICE_CLAIMS_DIR: claimsDir },
      });
      assert.match(result.stdout, /refused android Abandoned Pixel[^\n]*live-owner/);
      assert.match(result.stdout, hint);
      assert.equal(
        fs.existsSync(hashedClaimPath(claimsDir, 'local:android:none:emulator-5554')),
        true,
      );
    } finally {
      fs.rmSync(claimsDir, { recursive: true, force: true });
    }
  },
);

const PRINTED_CLOSE_CLAIMS = [
  { family: 'apple', appleOs: 'ios', id: 'SIM-1', otherPlatform: 'android' },
  { family: 'apple', appleOs: 'macos', id: MACOS_DEVICE.id, otherPlatform: 'macos' },
  {
    family: 'apple',
    appleOs: 'macos',
    id: hostAppDevice(MACOS_DEVICE, 'com.apple.TextEdit').id,
    otherPlatform: 'web',
  },
  { family: 'android', id: 'emulator-5554', otherPlatform: 'ios' },
  { family: 'web', id: 'agent-browser-chrome', otherPlatform: 'android' },
] as const;

test.each(PRINTED_CLOSE_CLAIMS)(
  'the close printed for $id frees it when the environment sets $otherPlatform and strip',
  async ({ otherPlatform, ...device }) => {
    const claimsDir = mkdtempForTestSync('agent-device-cli-release-');
    const stateDir = mkdtempForTestSync('agent-device-cli-release-state-');
    const owner = readCurrentOwnerIdentity();
    const deviceKey = `local:${device.family}:${'appleOs' in device ? device.appleOs : 'none'}:${device.id}`;
    writeClaim(claimsDir, {
      deviceKey,
      id: device.id,
      name: 'Abandoned device',
      device,
      session: 'reused',
      ownerPid: owner.pid,
      ownerStartTime: owner.startTime,
      stateDir,
      abandonedAtMs: 1,
      unleasedLocal: true,
    });
    const runtime = await startDaemonRuntime({
      host: createTestHostEnvironment({
        env: {
          AGENT_DEVICE_CLAIMS_DIR: claimsDir,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
        },
      }),
      ownership: 'embedded',
      composeDeps: createDaemonRuntimeDeps,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    onTestFinished(async () => {
      await runtime.close();
    });
    const env = {
      AGENT_DEVICE_CLAIMS_DIR: claimsDir,
      AGENT_DEVICE_SESSION_LOCK: 'strip',
      AGENT_DEVICE_PLATFORM: otherPlatform,
    };
    const { stdout } = await runCliCapture(['device', 'release', '--stale'], { env });
    const command = /agent-device (close .*?) \(this also ends/.exec(stdout)?.[1];
    assert.ok(command, stdout);
    assert.equal(fs.existsSync(hashedClaimPath(claimsDir, deviceKey)), true);

    const closed = await runCliCapture(command.split(' '), {
      env,
      // Without progress events the daemon answers with one plain reply.
      sendToDaemon: async ({ meta, ...request }) =>
        await postToDaemon(runtime, { ...request, meta: { ...meta, requestProgress: undefined } }),
    });
    assert.equal(closed.code, null, closed.stdout + closed.stderr);
    assert.equal(fs.existsSync(hashedClaimPath(claimsDir, deviceKey)), false);
    // A platform flag alone survives a live session's strip lock only under reject.
    const close = closed.calls.find((call) => call.command === 'close');
    assert.equal(close?.meta?.lockPolicy, device.family === 'web' ? 'reject' : 'strip');
  },
);

test('device release --stale renders per-claim outcomes with refusal hints in text mode', async () => {
  const claimsDir = mkdtempForTestSync('agent-device-cli-release-');
  const stateDir = mkdtempForTestSync('agent-device-cli-release-state-');
  const owner = readCurrentOwnerIdentity();
  try {
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5554',
      id: 'emulator-5554',
      name: 'Dead Pixel',
      session: 'dead-session',
      ownerPid: 999_999_999,
      ownerStartTime: 'old-start-time',
      stateDir,
    });
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5556',
      id: 'emulator-5556',
      name: 'Live Pixel',
      session: 'live-session',
      ownerPid: owner.pid,
      ownerStartTime: owner.startTime,
      stateDir: process.cwd(),
    });
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5558',
      id: 'emulator-5558',
      name: 'Reused Pixel',
      session: 'reused-session',
      ownerPid: owner.pid,
      ownerStartTime: staleBirthTokenLike(owner.startTime),
      stateDir: process.cwd(),
    });

    const result = await runCliCapture(['device', 'release', '--stale'], {
      env: { AGENT_DEVICE_CLAIMS_DIR: claimsDir },
    });
    assert.match(result.stdout, /released android Dead Pixel session=dead-session/);
    assert.match(result.stdout, /refused android Live Pixel session=live-session[^\n]*live-owner/);
    assert.match(result.stdout, /agent-device daemon stop --state-dir/);
    assert.match(
      result.stdout,
      /refused android Reused Pixel session=reused-session[^\n]*owner-pid-reused \(owner-process-reused\); only reclaimable owners are released/,
    );
    assert.equal(
      fs.existsSync(hashedClaimPath(claimsDir, 'local:android:none:emulator-5558')),
      true,
    );
  } finally {
    fs.rmSync(claimsDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('device release --stale keeps the claim while durable resources cannot be settled', async () => {
  const claimsDir = mkdtempForTestSync('agent-device-cli-release-');
  const ownerStateDir = mkdtempForTestSync('agent-device-cli-release-owner-');
  try {
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5554',
      id: 'emulator-5554',
      name: 'Dead Pixel',
      session: 'dead-session',
      ownerPid: 999_999_999,
      ownerStartTime: 'old-start-time',
      stateDir: ownerStateDir,
    });
    // The dead owner left an attributable durable resource whose recorded
    // device is NOT this claim's device: exact-owner recovery refuses it, and
    // the claim must survive until the resource reaches a terminal state.
    const resourcePath = appLogResourceStore.resolvePath(
      path.join(ownerStateDir, 'sessions', 'dead-session'),
    );
    appLogResourceStore.write(
      resourcePath,
      createDurableResourceEnvelope({
        resourceKind: 'app-log',
        sessionId: 'dead-session',
        device: { id: 'some-other-device', family: 'android', kind: 'emulator' },
        owner: localRuntimeOwner('android'),
        fence: { token: 'fence', generation: 1 },
        lifecycle: 'open',
        descriptor: { version: 1, body: { pid: 123 } },
      }),
    );

    const result = await runCliCapture(['device', 'release', '--stale', '--json'], {
      env: { AGENT_DEVICE_CLAIMS_DIR: claimsDir },
    });
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.success, true);
    assert.equal(payload.data.released.length, 0);
    assert.equal(payload.data.retained.length, 1);
    assert.equal(payload.data.retained[0].reason, 'app-log-owner-mismatch');
    assert.equal(
      fs.existsSync(hashedClaimPath(claimsDir, 'local:android:none:emulator-5554')),
      true,
    );
    assert.equal(fs.existsSync(resourcePath), true);
  } finally {
    fs.rmSync(claimsDir, { recursive: true, force: true });
    fs.rmSync(ownerStateDir, { recursive: true, force: true });
  }
});

test('device release --stale keeps the claim when resource evidence is unreadable', async () => {
  const claimsDir = mkdtempForTestSync('agent-device-cli-release-');
  const ownerStateDir = mkdtempForTestSync('agent-device-cli-release-owner-');
  try {
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5554',
      id: 'emulator-5554',
      name: 'Dead Pixel',
      session: 'dead-session',
      ownerPid: 999_999_999,
      ownerStartTime: 'old-start-time',
      stateDir: ownerStateDir,
    });
    const resourcePath = appLogResourceStore.resolvePath(
      path.join(ownerStateDir, 'sessions', 'dead-session'),
    );
    fs.mkdirSync(path.dirname(resourcePath), { recursive: true });
    fs.writeFileSync(resourcePath, '{');

    const result = await runCliCapture(['device', 'release', '--stale', '--json'], {
      env: { AGENT_DEVICE_CLAIMS_DIR: claimsDir },
    });
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.data.retained.length, 1);
    assert.equal(payload.data.retained[0].reason, 'app-log-descriptor-invalid');
    assert.equal(
      fs.existsSync(hashedClaimPath(claimsDir, 'local:android:none:emulator-5554')),
      true,
    );
  } finally {
    fs.rmSync(claimsDir, { recursive: true, force: true });
    fs.rmSync(ownerStateDir, { recursive: true, force: true });
  }
});

test('stale release inspects retained resource evidence before gateway composition', async () => {
  const claimsDir = mkdtempForTestSync('agent-device-cli-release-');
  const ownerStateDir = mkdtempForTestSync('agent-device-cli-release-owner-');
  try {
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5554',
      id: 'emulator-5554',
      name: 'Dead Pixel',
      session: 'dead-session',
      ownerPid: 999_999_999,
      ownerStartTime: 'old-start-time',
      stateDir: ownerStateDir,
    });
    const resourcePath = appLogResourceStore.resolvePath(
      path.join(ownerStateDir, 'sessions', 'dead-session'),
    );
    fs.mkdirSync(path.dirname(resourcePath), { recursive: true });
    fs.writeFileSync(resourcePath, '{');
    process.env.AGENT_DEVICE_CLAIMS_DIR = claimsDir;
    const composed: string[] = [];
    const outcomes = await runStaleDeviceClaimRelease({}, createLiveTestHostEnvironment(), {
      composeRecovery: (stateDir) => {
        composed.push(stateDir);
        throw new Error('retained evidence must not compose a gateway');
      },
    });
    assert.deepEqual(composed, []);
    assert.equal(outcomes[0]?.status, 'retained');
    assert.equal(outcomes[0]?.reason, 'app-log-descriptor-invalid');
    assert.equal(fs.readFileSync(resourcePath, 'utf8'), '{');
  } finally {
    delete process.env.AGENT_DEVICE_CLAIMS_DIR;
    fs.rmSync(claimsDir, { recursive: true, force: true });
    fs.rmSync(ownerStateDir, { recursive: true, force: true });
  }
});

test('recovery is composed per claim from the stale owner state dir, never the caller', async () => {
  const claimsDir = mkdtempForTestSync('agent-device-cli-release-');
  const ownerDirA = mkdtempForTestSync('agent-device-cli-release-owner-a-');
  const ownerDirB = mkdtempForTestSync('agent-device-cli-release-owner-b-');
  try {
    // Two dead owners with the SAME session name in different state dirs: the
    // adversarial shape from review — one caller-scoped store would clear the
    // wrong worktree's records for that session name.
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5554',
      id: 'emulator-5554',
      name: 'Dead Pixel A',
      session: 'shared-session',
      ownerPid: 999_999_999,
      ownerStartTime: 'old-start-time',
      stateDir: ownerDirA,
    });
    writeClaim(claimsDir, {
      deviceKey: 'local:android:none:emulator-5556',
      id: 'emulator-5556',
      name: 'Dead Pixel B',
      session: 'shared-session',
      ownerPid: 999_999_999,
      ownerStartTime: 'old-start-time',
      stateDir: ownerDirB,
    });
    process.env.AGENT_DEVICE_CLAIMS_DIR = claimsDir;

    const composedFor: string[] = [];
    const outcomes = await runStaleDeviceClaimRelease({}, createLiveTestHostEnvironment(), {
      composeRecovery: (stateDir) => {
        composedFor.push(stateDir);
        return {
          reconcile: async (claim) => {
            assert.equal(claim.stateDir, stateDir);
            return { status: 'reconciled' };
          },
          dispose: async () => {},
        };
      },
    });

    assert.deepEqual([...composedFor].sort(), [ownerDirA, ownerDirB].sort());
    assert.equal(outcomes.filter((outcome) => outcome.status === 'released').length, 2);
  } finally {
    delete process.env.AGENT_DEVICE_CLAIMS_DIR;
    fs.rmSync(claimsDir, { recursive: true, force: true });
    fs.rmSync(ownerDirA, { recursive: true, force: true });
    fs.rmSync(ownerDirB, { recursive: true, force: true });
  }
});
