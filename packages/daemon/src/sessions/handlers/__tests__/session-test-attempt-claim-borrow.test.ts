// #5129: a `test` attempt session (`<session>:test:<id>:<n>-<flow>:attempt-<k>`) runs on the
// device its own parent session opened. The attempt borrows the parent's live claim; an
// unrelated owner, a forged name from another workspace, and a claim no live daemon of this
// state dir recorded all still refuse. The parent keeps its claim, and its own coverage and
// close, after the attempt succeeds, fails, or is cleaned up.
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import * as hostProcess from '@agent-device/host-kit/process';
import {
  bindTestCommandHost,
  createLiveTestHostEnvironment,
  createTestHostEnvironment,
  mkdtempForTestSync,
  pinOwnProcessStartTime,
} from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';

vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/device-selection/dispatch-resolve')>();
  const { selectionFromResolveTargetDevice } =
    await import('../../../__tests__/support/device-selection-stub.ts');
  const resolveTargetDevice = vi.fn();
  return {
    ...actual,
    resolveTargetDevice,
    resolveTargetDeviceSelection: vi.fn(selectionFromResolveTargetDevice(resolveTargetDevice)),
  };
});
vi.mock('../../../core/device/device-ready.ts', () => ({
  ensureDeviceReady: vi.fn(async () => {}),
}));
vi.mock('@agent-device/platform-android/mechanics', () => ({
  activateAndroidTestIme: vi.fn(async () => ({ activated: false })),
  restoreAndroidTestIme: vi.fn(async () => ({ restored: false, reason: 'no-record' })),
  stopAndroidHostSnapshotHelperSession: vi.fn(async () => {}),
  resolveAndroidPackageForOpen: vi.fn(),
  inferAndroidPackageAfterOpen: vi.fn(
    async (_device, _target, currentAppBundleId) => currentAppBundleId,
  ),
}));
pinOwnProcessStartTime(hostProcess);

import { resolveTargetDevice } from '@agent-device/device-selection/dispatch-resolve';
import { handleSessionCommands } from '../../../__tests__/support/handlers/session-command-harness.ts';
import {
  prepareApplicationOpenFixture,
  dispatchApplicationLifecycleEffect,
} from '../../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import {
  acquireDeviceClaim,
  inspectDeviceClaims,
} from '@agent-device/daemon-contracts/device-claims';
import { createDeviceClaimAdmission } from '../../../resources/device/device-claim-admission.ts';
import { deviceClaimConflictError } from '../../../resources/device/device-claim-conflict.ts';
import { resolveCallerScopeRoot } from '../../../sessions/session-routing.ts';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { SessionStore } from '../../../core/session-store.ts';
import type { DaemonRequest, DaemonResponse } from '../../../core/daemon-request.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { retainOrphanedDeviceClaims } from '../../../__tests__/support/device-claim-store.ts';

bindTestCommandHost();

const mockResolveTargetDevice = vi.mocked(resolveTargetDevice);
const mockDispatchOpen = vi.mocked(dispatchApplicationLifecycleEffect);
const mockPrepareOpen = vi.mocked(prepareApplicationOpenFixture);

const EMULATOR: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

function setup(): { stateDir: string; sessionStore: SessionStore } {
  const stateDir = mkdtempForTestSync('agent-device-test-attempt-claim-borrow-');
  process.env.AGENT_DEVICE_CLAIMS_DIR = path.join(stateDir, 'claims');
  return {
    stateDir,
    sessionStore: new SessionStore(
      path.join(stateDir, 'sessions'),
      createLiveTestHostEnvironment(),
    ),
  };
}

beforeEach(() => {
  mockResolveTargetDevice.mockResolvedValue(EMULATOR);
});

afterEach(() => {
  vi.clearAllMocks();
  mockResolveTargetDevice.mockResolvedValue(EMULATOR);
  mockPrepareOpen.mockImplementation(async () => {});
  mockDispatchOpen.mockImplementation(async () => {});
  delete process.env.AGENT_DEVICE_CLAIMS_DIR;
});

/**
 * The handler chain with nested dispatch wired to itself: a nested attempt request runs
 * through the real handlers against the same store and claim dir, exactly as the request
 * pipeline routes it.
 */
function harness(sessionStore: SessionStore) {
  const host = createTestHostEnvironment();
  const logPath = path.join(mkdtempForTestSync('agent-device-attempt-log'), 'daemon.log');
  const run = async (request: Omit<DaemonRequest, 'token'>): Promise<DaemonResponse | null> =>
    await handleSessionCommands({
      host,
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: { token: 'test', ...request },
      sessionName: request.session,
      logPath,
      sessionStore,
      invoke: async (nested) => await run(nested),
    });
  return run;
}

function claimSessions(): (string | undefined)[] {
  return inspectDeviceClaims({}, process.env).map((entry) => entry.claim?.session);
}

const PARENT = 'outer-parent';
const ATTEMPT = `${PARENT}:test:suite-1:1-first-launch:attempt-1`;

async function openParent(run: ReturnType<typeof harness>, cwd: string) {
  const response = await run({
    command: 'open',
    session: PARENT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd, requestId: 'parent-open' },
  });
  assert.equal(response?.ok, true, JSON.stringify(response));
  assert.deepEqual(claimSessions(), [PARENT]);
}

test('a .ad attempt launchApp open borrows the parent claim and the suite passes (#5129)', async () => {
  const { stateDir, sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-ad-');
  fs.writeFileSync(path.join(root, 'first-launch.ad'), 'context platform=android\nopen "Demo"\n');
  const run = harness(sessionStore);
  await openParent(run, root);

  const response = await run({
    command: 'test',
    session: PARENT,
    positionals: [path.join(root, 'first-launch.ad')],
    flags: {},
    meta: { cwd: root, requestId: 'suite-1' },
  });

  assert.equal(response?.ok, true, JSON.stringify(response));
  const data = response?.ok ? response.data : undefined;
  assert.equal(data?.passed, 1, JSON.stringify(data));
  assert.equal(data?.failed, 0);
  // The attempt ran and was cleaned up; the only claim is still the parent's.
  assert.deepEqual(claimSessions(), [PARENT]);
  assert.equal(sessionStore.get(ATTEMPT), undefined);
  assert.equal(sessionStore.get(PARENT)?.device.id, EMULATOR.id);
});

test('a Maestro launchApp attempt borrows the parent claim and the suite passes (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-maestro-');
  fs.writeFileSync(
    path.join(root, 'first-launch.yaml'),
    ['appId: demo.app', '---', '- launchApp', ''].join('\n'),
  );
  const run = harness(sessionStore);
  await openParent(run, root);

  const response = await run({
    command: 'test',
    session: PARENT,
    positionals: [path.join(root, 'first-launch.yaml')],
    flags: { platform: 'android', replayBackend: 'maestro' },
    meta: { cwd: root, requestId: 'suite-1' },
  });

  assert.equal(response?.ok, true, JSON.stringify(response));
  const data = response?.ok ? response.data : undefined;
  assert.equal(data?.passed, 1, JSON.stringify(data));
  assert.equal(data?.failed, 0);
  assert.deepEqual(claimSessions(), [PARENT]);
  assert.equal(sessionStore.get(ATTEMPT), undefined);
});

test('the parent keeps its claim, coverage, and close after a failing attempt (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-error-');
  fs.writeFileSync(path.join(root, 'first-launch.ad'), 'context platform=android\nopen "Demo"\n');
  const run = harness(sessionStore);
  await openParent(run, root);
  // The attempt's borrowed open fails after the borrow: the rollback must not touch the
  // parent's claim, and no claim of the attempt's own may be recorded.
  mockPrepareOpen.mockRejectedValueOnce(new Error('launch failed'));

  const response = await run({
    command: 'test',
    session: PARENT,
    positionals: [path.join(root, 'first-launch.ad')],
    flags: {},
    meta: { cwd: root, requestId: 'suite-1' },
  });

  assert.equal(response?.ok, true, JSON.stringify(response));
  const data = response?.ok ? response.data : undefined;
  assert.equal(data?.passed, 0);
  assert.equal(data?.failed, 1);
  assert.deepEqual(claimSessions(), [PARENT]);
  assert.equal(sessionStore.get(ATTEMPT), undefined);

  // The parent's own transient commands are still covered by its claim, and close ends it.
  const admission = createDeviceClaimAdmission({
    env: process.env,
    policy: 'transient-exclusive',
    command: 'install',
    session: PARENT,
    workspace: root,
    callerCwd: root,
    resolveScopeRoot: resolveCallerScopeRoot,
    claimConflictError: (device, conflict) =>
      deviceClaimConflictError(device, conflict, () => true),
    stateDir: sessionStore.resolveDaemonStateDir(),
    reconcileOrphanedDeviceClaim: retainOrphanedDeviceClaims,
  });
  await admission.admit(EMULATOR, localRuntimeOwner('android'));
  await admission[Symbol.asyncDispose]();
  assert.deepEqual(claimSessions(), [PARENT]);

  const close = await run({
    command: 'close',
    session: PARENT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'parent-close' },
  });
  assert.equal(close?.ok, true, JSON.stringify(close));
  assert.deepEqual(claimSessions(), []);
});

test('an attempt is refused a device held by an unrelated session (#5129)', async () => {
  const { stateDir, sessionStore } = setup();
  await acquireDeviceClaim({
    env: process.env,
    device: EMULATOR,
    session: 'unrelated',
    workspace: '/worktrees/current',
    stateDir,
    reconcileOrphanedDeviceClaim: retainOrphanedDeviceClaims,
  });
  const run = harness(sessionStore);

  // The attempt's parent holds nothing: the unrelated live owner refuses the attempt open.
  const open = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: '/worktrees/current', requestId: 'attempt-open' },
  });
  assert.equal(open?.ok, false);
  if (open?.ok) throw new Error('Expected the unrelated claim to refuse the attempt open.');
  assert.equal(open.error.code, 'DEVICE_IN_USE');
  // The unrelated session is not a store session of this daemon, so the refusal stays
  // anonymous about its owner, exactly as any foreign live claim is refused.
  assert.equal(open.error.details?.reason, 'DEVICE_CLAIM_LIVE_OWNER');

  // And the attempt's transient commands are refused by the same claim.
  const admission = createDeviceClaimAdmission({
    env: process.env,
    policy: 'transient-exclusive',
    command: 'install',
    session: ATTEMPT,
    workspace: '/worktrees/current',
    callerCwd: '/worktrees/current',
    resolveScopeRoot: resolveCallerScopeRoot,
    claimConflictError: (device, conflict) =>
      deviceClaimConflictError(device, conflict, () => true),
    stateDir,
    reconcileOrphanedDeviceClaim: retainOrphanedDeviceClaims,
  });
  await assert.rejects(
    async () => await admission.admit(EMULATOR, localRuntimeOwner('android')),
    (error: unknown) => (error as { code?: string }).code === 'DEVICE_IN_USE',
  );
  await admission[Symbol.asyncDispose]();
  assert.deepEqual(claimSessions(), ['unrelated']);
});

test('a forged attempt name from another workspace cannot borrow the parent claim (#5129)', async () => {
  const { stateDir, sessionStore } = setup();
  await acquireDeviceClaim({
    env: process.env,
    device: EMULATOR,
    session: PARENT,
    workspace: '/worktrees/victim',
    stateDir,
    reconcileOrphanedDeviceClaim: retainOrphanedDeviceClaims,
  });
  const run = harness(sessionStore);

  // The attacker pastes the attempt-shaped address of the victim's parent from another
  // workspace. The claim's workspace is not the request's, so nothing is borrowed.
  const open = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: '/worktrees/attacker', requestId: 'forged-open' },
  });
  assert.equal(open?.ok, false);
  if (open?.ok) throw new Error('Expected the forged attempt open to be refused.');
  assert.equal(open.error.code, 'DEVICE_IN_USE');

  const admission = createDeviceClaimAdmission({
    env: process.env,
    policy: 'transient-exclusive',
    command: 'install',
    session: ATTEMPT,
    workspace: '/worktrees/attacker',
    callerCwd: '/worktrees/attacker',
    resolveScopeRoot: resolveCallerScopeRoot,
    claimConflictError: (device, conflict) =>
      deviceClaimConflictError(device, conflict, () => true),
    stateDir,
    reconcileOrphanedDeviceClaim: retainOrphanedDeviceClaims,
  });
  await assert.rejects(
    async () => await admission.admit(EMULATOR, localRuntimeOwner('android')),
    (error: unknown) => (error as { code?: string }).code === 'DEVICE_IN_USE',
  );
  await admission[Symbol.asyncDispose]();
  assert.deepEqual(claimSessions(), [PARENT]);
});

test('a claim recorded by another daemon generation under the parent name is not borrowed', async () => {
  const { stateDir, sessionStore } = setup();
  // A claim under the parent's name, but recorded by a different state dir: no live daemon
  // of this state dir stands behind it, so an attempt may not run under it.
  const foreignStateDir = path.join(stateDir, 'foreign-daemon');
  fs.mkdirSync(foreignStateDir);
  await acquireDeviceClaim({
    env: process.env,
    device: EMULATOR,
    session: PARENT,
    workspace: '/worktrees/current',
    stateDir: foreignStateDir,
    reconcileOrphanedDeviceClaim: retainOrphanedDeviceClaims,
  });
  const run = harness(sessionStore);

  const open = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: '/worktrees/current', requestId: 'stale-open' },
  });
  assert.equal(open?.ok, false);
  if (open?.ok) throw new Error('Expected the stale-generation claim to refuse the attempt.');
  // The refusal is the claim-level one: no store session holds the device, so the attempt
  // reached claim acquisition and was refused by the record no live daemon of this state dir
  // stands behind. A borrow would have skipped exactly this refusal.
  assert.equal(open.error.code, 'DEVICE_IN_USE');
  assert.equal(open.error.details?.reason, 'DEVICE_CLAIM_LIVE_OWNER');
  assert.deepEqual(claimSessions(), [PARENT]);
});

test('after the parent closes, the attempt claims the device itself and releases only its own', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-reparent-');
  const run = harness(sessionStore);
  await openParent(run, root);
  const parentClose = await run({
    command: 'close',
    session: PARENT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'parent-close' },
  });
  assert.equal(parentClose?.ok, true, JSON.stringify(parentClose));
  assert.deepEqual(claimSessions(), []);

  // With no parent claim, the attempt's open takes a claim of its own under its own name.
  const open = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-open' },
  });
  assert.equal(open?.ok, true, JSON.stringify(open));
  assert.deepEqual(claimSessions(), [ATTEMPT]);

  // Its close releases exactly that claim.
  const attemptClose = await run({
    command: 'close',
    session: ATTEMPT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'attempt-close' },
  });
  assert.equal(attemptClose?.ok, true, JSON.stringify(attemptClose));
  assert.deepEqual(claimSessions(), []);
});
