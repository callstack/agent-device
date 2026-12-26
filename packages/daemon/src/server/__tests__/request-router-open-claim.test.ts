import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { test, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';

import path from 'node:path';
import crypto from 'node:crypto';
import { getResolveTargetDeviceMock } from '../../__tests__/support/request-router-dispatch-mocks.ts';
import { fakeCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';

vi.mock('../../core/device/device-ready.ts', () => ({ ensureDeviceReady: vi.fn(async () => {}) }));
vi.mock('@agent-device/host-kit/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/process')>();
  return { ...actual, readProcessStartTime: vi.fn(() => 'test-process-start') };
});
vi.mock('@agent-device/platform-apple/runner/operations', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/platform-apple/runner/operations')>();
  return {
    ...actual,
    detachIosRunnerSessionsForShutdown: vi.fn(async () => {}),
    notifyIosRunnerAppRelaunched: vi.fn(async () => {}),
    prewarmAppleRunnerCache: vi.fn(async () => {}),
    prewarmIosRunner: vi.fn(async () => {}),
    prepareIosRunner: vi.fn(async () => ({
      runner: { currentUptimeMs: 42 },
      connectMs: 0,
      healthCheckMs: 0,
    })),
    resolveRunnerAppBundleId: vi.fn(() => 'com.callstack.agentdevice.runner'),
    stopIosRunnerSession: vi.fn(async () => {}),
    stopAllIosRunnerSessions: vi.fn(async () => {}),
  };
});
vi.mock('@agent-device/platform-apple/app-lifecycle', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/platform-apple/app-lifecycle')>();
  return { ...actual, closeIosApp: vi.fn(async () => {}) };
});
vi.mock('@agent-device/platform-apple/app-resolution', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/platform-apple/app-resolution')>();
  return {
    ...actual,
    resolveIosApp: vi.fn(async (_device, app) => app),
  };
});
// Claim settlement asks the device when its current boot began; the daemon port fixture answers at
// `observeBootTimeMsFixture`, so these tests answer through that spy rather than mocking a leaf.
import { observeBootTimeMsFixture } from '../../__tests__/support/platform-services-fixture.ts';

import {
  createRequestHandler,
  lifecycleDeviceRuntimeGateway,
} from '../../__tests__/support/test-device-runtime-gateway.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import {
  awaitFixtureReadiness,
  dispatchApplicationLifecycleEffect,
} from '../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import { ensureDeviceReady } from '../../core/device/device-ready.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { buildAppNotInstalledError } from '@agent-device/platform-apple/app-resolution';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { inspectDeviceClaims } from '@agent-device/daemon-contracts/device-claims';
import { makeIosDevice, openRequest, storedClaimUpdatedAt } from './request-router-open-harness.ts';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';

const mockResolveTargetDevice = vi.mocked(getResolveTargetDeviceMock());
const mockEnsureDeviceReady = vi.mocked(ensureDeviceReady);
const mockObserveBoot = vi.mocked(observeBootTimeMsFixture);
const mockAwaitFixtureReadiness = vi.mocked(awaitFixtureReadiness);

function createOpenHandler(
  sessionStore: ReturnType<typeof makeSessionStore>,
  leaseRegistry = new LeaseRegistry(),
) {
  return createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry,
    deviceRuntimeGateway: lifecycleDeviceRuntimeGateway,
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    trackDownloadableArtifact: () => 'artifact-id',
  });
}

beforeEach(() => {
  mockResolveTargetDevice.mockReset();
  mockEnsureDeviceReady.mockReset();
  mockEnsureDeviceReady.mockResolvedValue(undefined);
  mockAwaitFixtureReadiness.mockReset();
  mockAwaitFixtureReadiness.mockResolvedValue(undefined);
  mockObserveBoot.mockReset();
  mockObserveBoot.mockResolvedValue({ observed: false, reason: 'unobserved' });
});

function seedLiveForeignClaim(claimsDir: string, device: DeviceInfo, foreignStateDir: string) {
  const deviceKey = `local:apple:ios:${device.id}`;
  fs.writeFileSync(
    path.join(claimsDir, `${crypto.createHash('sha256').update(deviceKey).digest('hex')}.json`),
    JSON.stringify({
      schemaVersion: 3,
      claimOwnerKind: 'open-session',
      unleasedLocal: true,
      deviceKey,
      device: {
        family: 'apple',
        appleOs: 'ios',
        id: device.id,
        name: device.name,
        kind: 'simulator',
      },
      session: 'shared',
      workspace: '/worktrees/live',
      stateDir: foreignStateDir,
      ownerPid: process.ppid,
      ownerStartTime: 'test-process-start',
      ownerToken: 'reboot-takeover-token',
      createdAtMs: 1,
      updatedAtMs: 1,
    }),
  );
}

test('open takes a live foreign claim whose device rebooted after the claim was taken', async () => {
  // #2538: host-global claims outlive a device reboot while the claiming daemon stays alive, so
  // the device's own boot is the only ownership proof that does, and `open` says what it released.
  const sessionStore = makeSessionStore('agent-device-router-open-reboot-');
  const device = makeIosDevice('SIM-REBOOTED');
  mockResolveTargetDevice.mockResolvedValue(device);
  const claimsDir = mkdtempForTestSync('agent-device-router-open-reboot-claims-');
  const foreignStateDir = mkdtempForTestSync('agent-device-router-open-reboot-foreign-');
  const previousClaimsDir = process.env.AGENT_DEVICE_CLAIMS_DIR;
  process.env.AGENT_DEVICE_CLAIMS_DIR = claimsDir;
  const bootedAtMs = Date.now();
  mockObserveBoot.mockResolvedValueOnce({ observed: true, bootedAtMs });

  try {
    seedLiveForeignClaim(claimsDir, device, foreignStateDir);

    const response = await createOpenHandler(sessionStore)(
      openRequest('reboot-takeover', { platform: 'ios' }, 'req-open-reboot-takeover'),
    );

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    expect(mockObserveBoot).toHaveBeenCalledWith(device);
    expect(response.data?.warnings).toContain(
      'Took the device from session "shared" in workspace "/worktrees/live": that device rebooted after its claim was taken, so its app and runner were already gone.',
    );
    expect(inspectDeviceClaims({ udid: device.id }, process.env)[0]?.claim?.session).toBe(
      'reboot-takeover',
    );
  } finally {
    if (previousClaimsDir === undefined) delete process.env.AGENT_DEVICE_CLAIMS_DIR;
    else process.env.AGENT_DEVICE_CLAIMS_DIR = previousClaimsDir;
    fs.rmSync(claimsDir, { recursive: true, force: true });
    fs.rmSync(foreignStateDir, { recursive: true, force: true });
  }
});

// The production reopen path never re-acquires the claim, so renewal has to ride the successful
// existing-session open itself: without it, an owner that came back after a reboot still carries a
// pre-reboot stamp and loses the device to the next caller that asks.
test('open renews the claim of an existing session that reopened its app after a reboot', async () => {
  const sessionStore = makeSessionStore('agent-device-router-open-renew-');
  const device = makeIosDevice('SIM-RENEWED');
  mockResolveTargetDevice.mockResolvedValue(device);
  const claimsDir = mkdtempForTestSync('agent-device-router-open-renew-claims-');
  const previousClaimsDir = process.env.AGENT_DEVICE_CLAIMS_DIR;
  process.env.AGENT_DEVICE_CLAIMS_DIR = claimsDir;

  try {
    const opened = await createOpenHandler(sessionStore)(
      openRequest('renew-owner', { platform: 'ios' }, 'req-open-renew-owner', {}, ['FixtureApp']),
    );
    expect(opened.ok).toBe(true);
    const claimedAtMs = storedClaimUpdatedAt(device);
    await new Promise((resolve) => setTimeout(resolve, 2));

    const reopened = await createOpenHandler(sessionStore)(
      openRequest('renew-owner', { platform: 'ios' }, 'req-open-renew-reopen', {}, ['FixtureApp']),
    );
    expect(reopened.ok).toBe(true);
    expect(storedClaimUpdatedAt(device)).toBeGreaterThan(claimedAtMs);

    mockObserveBoot.mockResolvedValueOnce({
      observed: true,
      bootedAtMs: claimedAtMs + 1,
    });
    const foreign = await createOpenHandler(sessionStore)(
      openRequest('renew-foreign', { platform: 'ios' }, 'req-open-renew-foreign', {}, [
        'FixtureApp',
      ]),
    );

    expect(foreign.ok).toBe(false);
    if (foreign.ok) return;
    expect(foreign.error.code).toBe('DEVICE_IN_USE');
    expect(inspectDeviceClaims({ udid: device.id }, process.env)[0]?.claim?.session).toBe(
      'renew-owner',
    );
  } finally {
    if (previousClaimsDir === undefined) delete process.env.AGENT_DEVICE_CLAIMS_DIR;
    else process.env.AGENT_DEVICE_CLAIMS_DIR = previousClaimsDir;
    fs.rmSync(claimsDir, { recursive: true, force: true });
  }
});

// The renewal is the owner's check that it still holds the device, and it runs before any device
// work: a foreign daemon that took the device mid-reopen must produce a refusal, not a successful
// launch on a device this session no longer owns.
test('an owner reopen that lost the device mid-flight reports the loss instead of launching', async () => {
  const sessionStore = makeSessionStore('agent-device-router-open-race-');
  const device = makeIosDevice('SIM-RACED');
  mockResolveTargetDevice.mockResolvedValue(device);
  const claimsDir = mkdtempForTestSync('agent-device-router-open-race-claims-');
  const foreignStateDir = mkdtempForTestSync('agent-device-router-open-race-foreign-');
  const previousClaimsDir = process.env.AGENT_DEVICE_CLAIMS_DIR;
  process.env.AGENT_DEVICE_CLAIMS_DIR = claimsDir;

  try {
    const opened = await createOpenHandler(sessionStore)(
      openRequest('race-owner', { platform: 'ios' }, 'req-open-race-owner', {}, ['FixtureApp']),
    );
    expect(opened.ok).toBe(true);

    seedLiveForeignClaim(claimsDir, device, foreignStateDir);

    const reopened = await createOpenHandler(sessionStore)(
      openRequest('race-owner', { platform: 'ios' }, 'req-open-race-reopen', {}, ['FixtureApp']),
    );

    expect(reopened.ok).toBe(false);
    if (!reopened.ok) {
      expect(reopened.error.code).toBe('DEVICE_IN_USE');
      // The claim belongs to another daemon's state dir, so its recorded owner stays: the caller
      // has to reach it through that workspace (#4923 keeps the cross-worktree recovery).
      expect(reopened.error.message).toContain('shared');
    }
    expect(inspectDeviceClaims({ udid: device.id }, process.env)[0]?.claim?.ownerToken).toBe(
      'reboot-takeover-token',
    );
  } finally {
    if (previousClaimsDir === undefined) delete process.env.AGENT_DEVICE_CLAIMS_DIR;
    else process.env.AGENT_DEVICE_CLAIMS_DIR = previousClaimsDir;
    fs.rmSync(claimsDir, { recursive: true, force: true });
    fs.rmSync(foreignStateDir, { recursive: true, force: true });
  }
});

test('a close never ends the session that reused the name of an abandoned claim', async () => {
  const sessionStore = makeSessionStore('agent-device-router-open-failed-');
  const abandoned = makeIosDevice('SIM-ABANDONED');
  const live = makeIosDevice('SIM-LIVE');
  vi.stubEnv('AGENT_DEVICE_CLAIMS_DIR', mkdtempForTestSync('agent-device-router-open-failed-'));
  const classifications = () =>
    Object.fromEntries(
      inspectDeviceClaims({}, process.env).map((entry) => [
        entry.claim?.device.id,
        entry.classification,
      ]),
    );
  try {
    const handler = createOpenHandler(sessionStore);
    const run = async (command: string, requestId: string, flags: Record<string, unknown>) =>
      await handler({
        ...openRequest('reused', flags, requestId, { sessionExplicit: true }),
        command,
        positionals: command === 'open' ? ['FixtureApp'] : [],
      });
    mockResolveTargetDevice.mockResolvedValue(abandoned);
    vi.mocked(dispatchApplicationLifecycleEffect).mockRejectedValueOnce(
      buildAppNotInstalledError('FixtureApp'),
    );
    expect(await run('open', 'req-failed', { platform: 'ios' })).toMatchObject({
      error: { code: 'APP_NOT_INSTALLED' },
    });
    mockResolveTargetDevice.mockResolvedValue(live);
    expect(await run('open', 'req-live', { platform: 'ios' })).toMatchObject({ ok: true });
    const both = { [abandoned.id]: 'abandoned', [live.id]: 'live' };
    expect(classifications()).toEqual(both);

    expect(await run('close', 'req-refused', { udid: abandoned.id })).toMatchObject({ ok: false });
    expect(sessionStore.get('reused')?.device.id).toBe(live.id);
    expect(classifications()).toEqual(both);

    expect(await run('close', 'req-close-live', { udid: live.id })).toMatchObject({ ok: true });
    expect(await run('close', 'req-close-abandoned', { udid: abandoned.id })).toMatchObject({
      ok: true,
    });
    expect(classifications()).toEqual({});
  } finally {
    vi.unstubAllEnvs();
  }
});
