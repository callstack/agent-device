// #5129: a `test` attempt session runs on the device its suite creator's parent session holds.
// The suite creator stamps its captured parent ref onto the attempt's nested dispatch; the claim
// gates borrow the parent's live claim only while that ref is still the live session, so a
// forged name, a stale binding after a same-name reopen, an unrelated owner, and a record no
// live daemon of this state dir stands behind all refuse. The attempt takes no claim of its own,
// so its close releases nothing; the parent keeps its claim, snapshot, and close after the
// attempt succeeds, fails, or is cancelled.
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
  handleSnapshotCommands as handleSnapshotCommandsWithRuntime,
  androidCapture,
} from '../../../__tests__/support/handlers/snapshot-handler.fixtures.ts';
import { legacyDispatchCapture } from '../../../__tests__/support/legacy-snapshot-capture-fixture.ts';
import {
  prepareApplicationOpenFixture,
  dispatchApplicationLifecycleEffect,
} from '../../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import {
  acquireDeviceClaim,
  inspectDeviceClaims,
  type DeviceClaimSessionOwnership,
} from '@agent-device/daemon-contracts/device-claims';
import { createDeviceClaimAdmission } from '../../../resources/device/device-claim-admission.ts';
import { deviceClaimConflictError } from '../../../resources/device/device-claim-conflict.ts';
import { resolveCallerScopeRoot } from '../../../sessions/session-routing.ts';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import {
  markRequestCanceled,
  registerRequestAbort,
  clearRequestAbortRegistration,
} from '@agent-device/host-kit/request';
import { SessionStore } from '../../../core/session-store.ts';
import type { SessionRef } from '../../../core/session-state.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { errorResponse } from '@agent-device/kernel/contracts';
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
const EMULATOR_TWO: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5556',
  name: 'Pixel 8 Pro',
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
  legacyDispatchCapture.mockResolvedValue(androidCapture([]));
});

afterEach(() => {
  vi.clearAllMocks();
  mockResolveTargetDevice.mockResolvedValue(EMULATOR);
  mockPrepareOpen.mockImplementation(async () => {});
  mockDispatchOpen.mockImplementation(async () => {});
  legacyDispatchCapture.mockResolvedValue(androidCapture([]));
  delete process.env.AGENT_DEVICE_CLAIMS_DIR;
});

/**
 * The handler chain with nested dispatch wired to itself: a nested attempt request runs through
 * the real handlers against the same store and claim dir, exactly as the request pipeline routes
 * it. `snapshot` drives the real snapshot route so a parent's post-attempt observation is a real
 * device read, not a synthetic admission call.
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
      invoke: async (nested) => {
        const nestedResponse = await run(nested);
        if (nestedResponse === null) {
          throw new Error(`Nested command had no handler: ${nested.command}`);
        }
        return nestedResponse;
      },
    });
  // The real snapshot route over the suite's snapshot runtime fixture: a genuine device read of
  // the parent's bound device, not a synthetic admission call.
  const snapshot = async (
    session: string,
    cwd: string,
    requestId: string,
  ): Promise<DaemonResponse | null> =>
    await handleSnapshotCommandsWithRuntime({
      createCommandSurface: fakeCreateCommandSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 'test',
        command: 'snapshot',
        session,
        positionals: [],
        flags: {},
        meta: { cwd, requestId },
      },
      sessionName: session,
      logPath,
      sessionStore,
    });
  return { run, snapshot };
}

function claimSessions(): (string | undefined)[] {
  return inspectDeviceClaims({}, process.env).map((entry) => entry.claim?.session);
}

function claimOwnerTokens(): (string | undefined)[] {
  return inspectDeviceClaims({}, process.env).map((entry) => entry.claim?.ownerToken);
}

/** The app positionals the lifecycle fixture dispatched as platform closes, in order. */
function dispatchedAppCloses(): string[][] {
  return mockDispatchOpen.mock.calls
    .filter(([, command]) => command === 'close')
    .map(([, , positionals]) => positionals);
}

const PARENT = 'outer-parent';
const ATTEMPT = `${PARENT}:test:suite-1:1-first-launch:attempt-1`;

async function openParent(
  run: ReturnType<typeof harness>['run'],
  cwd: string,
  requestId = 'parent-open',
  app = 'Demo',
) {
  const response = await run({
    command: 'open',
    session: PARENT,
    positionals: [app],
    flags: { platform: 'android' },
    meta: { cwd, requestId },
  });
  assert.equal(response?.ok, true, JSON.stringify(response));
  assert.deepEqual(claimSessions(), [PARENT]);
}

function makeAdmission(
  stateDir: string,
  session: string,
  cwd: string,
  attemptParent?: {
    parentSession: string;
    resolveOwnership: () => DeviceClaimSessionOwnership | undefined;
  },
) {
  return createDeviceClaimAdmission({
    env: process.env,
    policy: 'transient-exclusive',
    command: 'install',
    session,
    workspace: cwd,
    callerCwd: cwd,
    resolveScopeRoot: resolveCallerScopeRoot,
    claimConflictError: (device, conflict) =>
      deviceClaimConflictError(device, conflict, () => true),
    stateDir,
    reconcileOrphanedDeviceClaim: retainOrphanedDeviceClaims,
    ...(attemptParent === undefined ? {} : { attemptParent }),
  });
}

const isDeviceInUse = (error: unknown) => (error as { code?: string }).code === 'DEVICE_IN_USE';

test('the parent keeps its claim, snapshot, and close after a failing attempt (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-error-');
  fs.writeFileSync(path.join(root, 'first-launch.ad'), 'context platform=android\nopen "Demo"\n');
  const { run, snapshot } = harness(sessionStore);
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
  const snap = await snapshot(PARENT, root, 'parent-snapshot-after-fail');
  assert.equal(snap?.ok, true, JSON.stringify(snap));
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

test('the parent keeps its claim, snapshot, and close after a cancelled attempt (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-cancel-');
  fs.writeFileSync(path.join(root, 'first-launch.ad'), 'context platform=android\nopen "Demo"\n');
  const { run, snapshot } = harness(sessionStore);
  await openParent(run, root);
  const originalToken = claimOwnerTokens()[0];

  // Cancel the suite while the attempt's borrowed open is in flight. The handler harness does not
  // stand up the transport that registers the suite request's abort controller, so do it here.
  let prepareCalls = 0;
  mockPrepareOpen.mockImplementationOnce(async () => {
    prepareCalls += 1;
    markRequestCanceled('suite-1');
  });
  const suiteRegistration = registerRequestAbort('suite-1');
  let response: DaemonResponse | null = null;
  let thrown: unknown;
  try {
    response = await run({
      command: 'test',
      session: PARENT,
      positionals: [path.join(root, 'first-launch.ad')],
      flags: {},
      meta: { cwd: root, requestId: 'suite-1' },
    });
  } catch (error) {
    thrown = error;
  } finally {
    clearRequestAbortRegistration(suiteRegistration);
  }

  // The borrowed open reached prepare (the hook ran during it), and the attempt ended as a typed
  // cancellation — an unrelated error fails here. The assertion checks the public typed reason
  // structurally: 'request_canceled' on a COMMAND_FAILED error.
  assert.equal(prepareCalls, 1);
  if (thrown !== undefined) {
    const thrownError = thrown as { code?: string; details?: { reason?: string } };
    assert.ok(
      thrown instanceof Error &&
        thrownError.code === 'COMMAND_FAILED' &&
        thrownError.details?.reason === 'request_canceled',
      `unrelated error during cancelled suite: ${String(thrown)}`,
    );
  } else {
    assert.equal(response?.ok, true, JSON.stringify(response));
    const data = response?.ok ? response.data : undefined;
    assert.equal(data?.passed, 0);
    assert.equal(data?.failed, 1);
    const failed = (
      data?.tests as Array<{ status?: string; error?: { details?: { reason?: string } } }>
    )?.[0];
    assert.equal(failed?.status, 'failed');
    assert.equal(
      failed?.error?.details?.reason,
      'request_canceled',
      `expected a typed cancellation, got: ${JSON.stringify(failed?.error)}`,
    );
  }

  // The cancelled attempt left the parent's original claim token intact and published nothing.
  assert.deepEqual(claimOwnerTokens(), [originalToken]);
  assert.deepEqual(claimSessions(), [PARENT]);
  assert.equal(sessionStore.get(ATTEMPT), undefined);
  const snap = await snapshot(PARENT, root, 'parent-snapshot-after-cancel');
  assert.equal(snap?.ok, true, JSON.stringify(snap));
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

test('an attempt-like name in the same workspace with no binding is refused at both gates', async () => {
  const { stateDir, sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-forged-');
  const { run } = harness(sessionStore);
  await openParent(run, root);

  // The open gate: the attempt-shaped address alone, from the parent's own workspace, with no
  // suite-creator binding, meets the parent's session contention refusal.
  const open = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'forged-open' },
  });
  assert.equal(open?.ok, false);
  if (open?.ok) throw new Error('Expected the unbound attempt-shaped open to be refused.');
  assert.equal(open.error.code, 'DEVICE_IN_USE');

  // The admission gate: the same unbound address is refused by the parent's live claim.
  const admission = makeAdmission(stateDir, ATTEMPT, root);
  await assert.rejects(
    async () => await admission.admit(EMULATOR, localRuntimeOwner('android')),
    isDeviceInUse,
  );
  await admission[Symbol.asyncDispose]();
  assert.deepEqual(claimSessions(), [PARENT]);
});

test('a stale binding after a same-name same-daemon reopen is refused at both gates', async () => {
  const { stateDir, sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-stale-');
  const { run } = harness(sessionStore);
  await openParent(run, root, 'parent-open-1');
  // The suite creator captures the parent ref and its ownership at suite start.
  const captured = sessionStore.lookup(PARENT) as SessionRef;
  const firstOwnership = captured.session.deviceClaim;
  const firstToken = claimOwnerTokens()[0];
  assert.ok(firstOwnership !== undefined);

  // The parent closes and reopens under the same name and daemon: a new lifetime and claim.
  const firstClose = await run({
    command: 'close',
    session: PARENT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'parent-close-1' },
  });
  assert.equal(firstClose?.ok, true, JSON.stringify(firstClose));
  assert.deepEqual(claimSessions(), []);
  await openParent(run, root, 'parent-open-2');
  const reopenedToken = claimOwnerTokens()[0];
  assert.notEqual(reopenedToken, firstToken);

  // The stale binding names the closed lifetime: the open gate refuses and leaves the
  // reopened parent's claim untouched.
  const staleOpen = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'stale-attempt-open' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(staleOpen?.ok, false);
  if (staleOpen?.ok) throw new Error('Expected the stale binding to be refused.');
  assert.equal(staleOpen.error.code, 'DEVICE_IN_USE');
  assert.deepEqual(claimOwnerTokens(), [reopenedToken]);

  // The admission gate refuses the stale binding too: the record now carries the reopened
  // parent's token, which the captured pre-reopen ownership no longer matches.
  const admission = makeAdmission(stateDir, ATTEMPT, root, {
    parentSession: PARENT,
    resolveOwnership: () => firstOwnership,
  });
  await assert.rejects(
    async () => await admission.admit(EMULATOR, localRuntimeOwner('android')),
    isDeviceInUse,
  );
  await admission[Symbol.asyncDispose]();
  assert.deepEqual(claimOwnerTokens(), [reopenedToken]);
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
  const { run } = harness(sessionStore);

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
  assert.equal(open.error.details?.reason, 'DEVICE_CLAIM_LIVE_OWNER');

  const admission = makeAdmission(stateDir, ATTEMPT, '/worktrees/current');
  await assert.rejects(
    async () => await admission.admit(EMULATOR, localRuntimeOwner('android')),
    isDeviceInUse,
  );
  await admission[Symbol.asyncDispose]();
  assert.deepEqual(claimSessions(), ['unrelated']);
});

test('a verified binding borrows only the parent device, never another', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-other-device-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  // The attempt targets a different device than the parent holds: the binding borrows nothing
  // there, so the attempt takes its own claim on it while the parent keeps the first.
  mockResolveTargetDevice.mockResolvedValue(EMULATOR_TWO);
  const attemptOpen = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-open-other-device' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(attemptOpen?.ok, true, JSON.stringify(attemptOpen));

  const claims = inspectDeviceClaims({}, process.env);
  const parentClaim = claims.find((entry) => entry.claim?.device.id === EMULATOR.id)?.claim;
  const attemptClaim = claims.find((entry) => entry.claim?.device.id === EMULATOR_TWO.id)?.claim;
  assert.equal(parentClaim?.session, PARENT);
  assert.equal(attemptClaim?.session, ATTEMPT);

  // The attempt's close releases only its own claim; the parent keeps the first device.
  const attemptClose = await run({
    command: 'close',
    session: ATTEMPT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'attempt-close' },
  });
  assert.equal(attemptClose?.ok, true, JSON.stringify(attemptClose));
  const remaining = inspectDeviceClaims({}, process.env);
  assert.deepEqual(
    remaining.map((entry) => [entry.claim?.device.id, entry.claim?.session]),
    [[EMULATOR.id, PARENT]],
  );
});

test('a same-address record with a changed token is refused while the parent ref is current', async () => {
  const { stateDir, sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-changed-token-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;
  const parentOwnership = sessionStore.resolveCurrent(captured)?.deviceClaim;
  assert.ok(parentOwnership !== undefined);

  // Replace the device record with one that keeps the parent's address and workspace but carries
  // a different ownership token, while the parent ref stays current.
  const entry = inspectDeviceClaims({}, process.env).find(
    (candidate) => candidate.claim?.device.id === EMULATOR.id,
  );
  assert.ok(entry?.filePath !== undefined);
  const record = JSON.parse(fs.readFileSync(entry.filePath, 'utf8')) as { ownerToken: string };
  record.ownerToken = 'a-replacement-token';
  fs.writeFileSync(entry.filePath, JSON.stringify(record));

  // The admission gate re-checks the record against the parent's own ownership under the claim
  // lock and refuses the mismatch; the replacement is neither released nor mutated.
  const admission = makeAdmission(stateDir, ATTEMPT, root, {
    parentSession: PARENT,
    resolveOwnership: () => parentOwnership,
  });
  await assert.rejects(
    async () => await admission.admit(EMULATOR, localRuntimeOwner('android')),
    isDeviceInUse,
  );
  await admission[Symbol.asyncDispose]();
  const after = inspectDeviceClaims({}, process.env);
  assert.equal(after.length, 1);
  assert.equal(after[0]?.claim?.ownerToken, 'a-replacement-token');
});

test('a claim replaced during preparation stops the borrowed open and leaves the replacement intact', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-prepare-replace-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  // During preparation, replace the device record with a different session's claim.
  mockPrepareOpen.mockImplementationOnce(async () => {
    const entry = inspectDeviceClaims({}, process.env).find(
      (candidate) => candidate.claim?.device.id === EMULATOR.id,
    );
    assert.ok(entry?.filePath !== undefined);
    const record = JSON.parse(fs.readFileSync(entry.filePath, 'utf8')) as {
      ownerToken: string;
      session: string;
    };
    record.ownerToken = 'replacement-token';
    record.session = 'replacement-session';
    fs.writeFileSync(entry.filePath, JSON.stringify(record));
  });

  const open = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-open-replaced' },
    internal: { testAttemptParent: captured },
  });

  // The borrowed open is refused before any app effect, and the replacement is untouched.
  assert.equal(open?.ok, false);
  if (open?.ok) throw new Error('Expected the replaced claim to stop the borrowed open.');
  assert.equal(open.error.code, 'DEVICE_IN_USE');
  assert.deepEqual(claimOwnerTokens(), ['replacement-token']);
});

test('a borrowed attempt reopened after the parent released is refused before preparation (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-reopen-lost-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  // The attempt borrows the parent's claim at open and stays open.
  const first = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-reopen-lost-first' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(first?.ok, true, JSON.stringify(first));

  // The parent ends its claim before the repeat open.
  const parentClose = await run({
    command: 'close',
    session: PARENT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'parent-close-before-repeat' },
  });
  assert.equal(parentClose?.ok, true, JSON.stringify(parentClose));
  assert.deepEqual(claimSessions(), []);

  // The repeat open of the borrowed attempt is refused with the typed reason: it borrowed a
  // claim that no longer exists, and the refusal precedes any preparation or app effect.
  const repeat = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-reopen-lost-repeat' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(repeat?.ok, false);
  if (repeat?.ok) throw new Error('Expected the lost borrow to refuse the repeat open.');
  assert.equal(repeat.error.code, 'DEVICE_IN_USE');
  assert.equal(repeat.error.details?.reason, 'borrowed-claim-lost-during-open');
  assert.deepEqual(claimSessions(), []);
});

test('a borrowed attempt reopened without the trusted parent binding is refused (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-reopen-unbound-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  // The attempt borrows the parent's claim at open, which marks the session record.
  const first = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-reopen-unbound-first' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(first?.ok, true, JSON.stringify(first));
  assert.equal(sessionStore.lookup(ATTEMPT)?.session.borrowedAttemptParent, true);
  const prepareCalls = mockPrepareOpen.mock.calls.length;

  // A repeat open without the suite creator's binding cannot prove the borrow: it refuses
  // before preparation or dispatch, and the parent's claim is untouched.
  const repeat = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-reopen-unbound-repeat' },
  });
  assert.equal(repeat?.ok, false);
  if (repeat?.ok) throw new Error('Expected the unbound reopen of a borrowed attempt to refuse.');
  assert.equal(repeat.error.code, 'DEVICE_IN_USE');
  assert.equal(repeat.error.details?.reason, 'borrowed-claim-lost-during-open');
  assert.equal(mockPrepareOpen.mock.calls.length, prepareCalls);
  assert.deepEqual(claimSessions(), [PARENT]);
});

test('the provisional publish marks a borrowed open before the lifecycle hook runs (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-provisional-mark-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  let markerAtHook: boolean | undefined;
  const open = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-provisional-mark' },
    internal: {
      testAttemptParent: captured,
      openLifecycle: {
        beforeDispatch: async () => {
          markerAtHook = sessionStore.lookup(ATTEMPT)?.session.borrowedAttemptParent === true;
          return undefined;
        },
      },
    },
  });
  assert.equal(open?.ok, true, JSON.stringify(open));
  // The first published record — the one the hook already saw — carried the borrow fact.
  assert.equal(markerAtHook, true);
  assert.equal(sessionStore.lookup(ATTEMPT)?.session.borrowedAttemptParent, true);
});

test('an incomplete borrowed open leaves a marked record that refuses unbound reopens (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-incomplete-open-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;
  const dispatchesAfterParent = mockDispatchOpen.mock.calls.length;

  // The lifecycle hook fails before dispatch: the open aborts without a launch, but the
  // provisional record stays — and it already carries the borrow fact.
  const failed = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-incomplete-open' },
    internal: {
      testAttemptParent: captured,
      openLifecycle: {
        beforeDispatch: async () => errorResponse('COMMAND_FAILED', 'recording failed'),
      },
    },
  });
  assert.equal(failed?.ok, false);
  assert.equal(mockDispatchOpen.mock.calls.length, dispatchesAfterParent);
  assert.equal(sessionStore.lookup(ATTEMPT)?.session.borrowedAttemptParent, true);
  const prepareCallsAfterFailed = mockPrepareOpen.mock.calls.length;

  // The unbound repeat open cannot prove the borrow: typed refusal, no preparation.
  const repeat = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-incomplete-unbound-repeat' },
  });
  assert.equal(repeat?.ok, false);
  if (repeat?.ok) throw new Error('Expected the unbound reopen to refuse the incomplete open.');
  assert.equal(repeat.error.code, 'DEVICE_IN_USE');
  assert.equal(repeat.error.details?.reason, 'borrowed-claim-lost-during-open');
  assert.equal(mockPrepareOpen.mock.calls.length, prepareCallsAfterFailed);
});

test('a parent retired before the ownership check cannot authorize its attempt (#5129)', async () => {
  const { stateDir, sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-retired-parent-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  // The admission is constructed while the parent is live and holds the claim.
  const admission = makeAdmission(stateDir, ATTEMPT, root, {
    parentSession: PARENT,
    resolveOwnership: () => sessionStore.resolveCurrent(captured)?.deviceClaim,
  });

  // The parent retires while its durable claim record survives.
  assert.ok(sessionStore.retire(captured));
  const tokensBefore = claimOwnerTokens();

  // The coverage check resolves the retired parent to no ownership under the claim lock: the
  // surviving record authorizes nothing, and the attempt's transient claim conflicts with the
  // record instead of borrowing it.
  await assert.rejects(
    async () => await admission.admit(EMULATOR, localRuntimeOwner('android')),
    isDeviceInUse,
  );
  assert.deepEqual(claimOwnerTokens(), tokensBefore);
});

test('a parent claim changed during preparation stops the reopen even while the record matches (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-parent-changed-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  const first = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-parent-changed-first' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(first?.ok, true, JSON.stringify(first));

  // During the second open's preparation the parent's recorded ownership changes while the
  // durable claim record still matches what the attempt borrowed.
  mockPrepareOpen.mockImplementationOnce(async () => {
    const parent = sessionStore.lookup(PARENT) as SessionRef;
    const current = parent.session.deviceClaim;
    assert.ok(current !== undefined);
    sessionStore.update(parent, {
      deviceClaim: { ...current, ownerToken: 'parent-reacquired-token' },
    });
  });

  const second = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-parent-changed-second' },
    internal: { testAttemptParent: captured },
  });

  // The settle gate compares the borrowed ownership against the parent's LIVE claim, not only
  // the record: a parent that no longer records the borrowed claim stops the reopen.
  assert.equal(second?.ok, false);
  if (second?.ok) throw new Error('Expected the changed parent claim to stop the reopen.');
  assert.equal(second.error.code, 'DEVICE_IN_USE');
  assert.equal(second.error.details?.reason, 'borrowed-claim-lost-during-open');
});

test('a claim replaced during the second prepare stops a reopened borrowed attempt (#5129)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-reopen-replace-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  // The first open borrows the parent and establishes the attempt session.
  const first = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-reopen-first' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(first?.ok, true, JSON.stringify(first));
  const dispatchesAfterFirst = mockDispatchOpen.mock.calls.length;

  // During the second open's preparation, replace the device record with a different
  // session's claim.
  mockPrepareOpen.mockImplementationOnce(async () => {
    const entry = inspectDeviceClaims({}, process.env).find(
      (candidate) => candidate.claim?.device.id === EMULATOR.id,
    );
    assert.ok(entry?.filePath !== undefined);
    const record = JSON.parse(fs.readFileSync(entry.filePath, 'utf8')) as {
      ownerToken: string;
      session: string;
    };
    record.ownerToken = 'replacement-token';
    record.session = 'replacement-session';
    fs.writeFileSync(entry.filePath, JSON.stringify(record));
  });

  const second = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-reopen-second' },
    internal: { testAttemptParent: captured },
  });

  // The reopened attempt is refused with the typed borrowed-claim reason before any app
  // effect: no second launch dispatch, and the replacement is untouched.
  assert.equal(second?.ok, false);
  if (second?.ok) {
    throw new Error('Expected the replaced claim to stop the reopened borrowed attempt.');
  }
  assert.equal(second.error.code, 'DEVICE_IN_USE');
  assert.equal(second.error.details?.reason, 'borrowed-claim-lost-during-open');
  assert.equal(mockDispatchOpen.mock.calls.length, dispatchesAfterFirst);
  assert.deepEqual(claimOwnerTokens(), ['replacement-token']);
});

test('a second overlapping holder still refuses an open that borrows the exempt parent', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-second-holder-');
  const { run } = harness(sessionStore);
  await openParent(run, root);
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  // A first attempt borrows the parent and opens the device, then stays open.
  const first = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-1-open' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(first?.ok, true, JSON.stringify(first));

  // A second attempt borrowing the same parent is refused: the first borrowed session still holds
  // the device, and the exemption covers the verified parent alone, not a second holder.
  const second = await run({
    command: 'open',
    session: `${PARENT}:test:suite-1:1-first-launch:attempt-2`,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-2-open' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(second?.ok, false);
  if (second?.ok) throw new Error('Expected the second holder to refuse the borrowing open.');
  assert.equal(second.error.code, 'DEVICE_IN_USE');
});

test('with no parent session, an attempt-shaped open claims the device itself and releases only its own', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-no-parent-');
  const { run } = harness(sessionStore);

  const open = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['Demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-open' },
  });
  assert.equal(open?.ok, true, JSON.stringify(open));
  assert.deepEqual(claimSessions(), [ATTEMPT]);

  const close = await run({
    command: 'close',
    session: ATTEMPT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'attempt-close' },
  });
  assert.equal(close?.ok, true, JSON.stringify(close));
  assert.deepEqual(claimSessions(), []);
});

// #5774: the attempt's script-issued close borrows the parent's device but not app ownership. The
// parent's record still names the app the attempt activated, so the attempt's targeted platform
// close withholds it: the parent keeps its claim, still reads the app without a relaunch, and its
// own close remains the dispatch that ends the app it names.
test('the parent keeps its named app through a script-issued attempt close (#5774)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-app-hold-');
  fs.writeFileSync(
    path.join(root, 'first-launch.ad'),
    'context platform=android\nopen "com.example.demo"\nclose\n',
  );
  const { run, snapshot } = harness(sessionStore);
  await openParent(run, root, 'parent-open', 'com.example.demo');

  const response = await run({
    command: 'test',
    session: PARENT,
    positionals: [path.join(root, 'first-launch.ad')],
    flags: {},
    meta: { cwd: root, requestId: 'suite-1' },
  });

  assert.equal(response?.ok, true, JSON.stringify(response));
  const data = response?.ok ? response.data : undefined;
  assert.equal(data?.passed, 1);
  assert.equal(data?.failed, 0);
  // The attempt's close left the app the parent still names running.
  assert.deepEqual(dispatchedAppCloses(), []);
  assert.equal(sessionStore.get(ATTEMPT), undefined);
  // The parent still holds its claim and still reads the app it names.
  assert.deepEqual(claimSessions(), [PARENT]);
  const snap = await snapshot(PARENT, root, 'parent-snapshot-after-attempt-close');
  assert.equal(snap?.ok, true, JSON.stringify(snap));
  // The parent's own close ends the app the parent names.
  const close = await run({
    command: 'close',
    session: PARENT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'parent-close' },
  });
  assert.equal(close?.ok, true, JSON.stringify(close));
  assert.deepEqual(dispatchedAppCloses(), [['com.example.demo']]);
  assert.deepEqual(claimSessions(), []);
});

// #5774: the suite's cleanup close (closeReplayTestSession) carries the same parent binding as a
// script-issued close, so it withholds the app the parent still names the same way.
test('the parent keeps its named app through the suite cleanup close (#5774)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-app-hold-cleanup-');
  fs.writeFileSync(path.join(root, 'first-launch.ad'), 'context platform=android\nopen "com.example.demo"\n');
  const { run, snapshot } = harness(sessionStore);
  await openParent(run, root, 'parent-open', 'com.example.demo');

  const response = await run({
    command: 'test',
    session: PARENT,
    positionals: [path.join(root, 'first-launch.ad')],
    flags: {},
    meta: { cwd: root, requestId: 'suite-1' },
  });

  assert.equal(response?.ok, true, JSON.stringify(response));
  const data = response?.ok ? response.data : undefined;
  assert.equal(data?.passed, 1);
  assert.equal(data?.failed, 0);
  // The suite cleanup closed the attempt without ending the app the parent still names.
  assert.deepEqual(dispatchedAppCloses(), []);
  assert.equal(sessionStore.get(ATTEMPT), undefined);
  assert.deepEqual(claimSessions(), [PARENT]);
  const snap = await snapshot(PARENT, root, 'parent-snapshot-after-cleanup');
  assert.equal(snap?.ok, true, JSON.stringify(snap));
  const close = await run({
    command: 'close',
    session: PARENT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'parent-close' },
  });
  assert.equal(close?.ok, true, JSON.stringify(close));
  assert.deepEqual(dispatchedAppCloses(), [['com.example.demo']]);
  assert.deepEqual(claimSessions(), []);
});

// #5774 negative control: an attempt close with no parent binding cannot prove the hold, so it
// ends the app exactly as it does today.
test('an attempt close with no parent binding ends the app as it does today (#5774)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-unbound-close-');
  const { run } = harness(sessionStore);
  await openParent(run, root, 'parent-open', 'com.example.demo');
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  // The attempt borrows the parent's claim and opens the app the parent names.
  const attemptOpen = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['com.example.demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-unbound-close-open' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(attemptOpen?.ok, true, JSON.stringify(attemptOpen));
  assert.equal(sessionStore.lookup(ATTEMPT)?.session.borrowedAttemptParent, true);

  // The close carries no parent binding: it ends the app as it does today.
  const close = await run({
    command: 'close',
    session: ATTEMPT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'attempt-unbound-close' },
  });
  assert.equal(close?.ok, true, JSON.stringify(close));
  assert.deepEqual(dispatchedAppCloses(), [['com.example.demo']]);
  // The parent keeps its claim: the unbound close released nothing of the parent's.
  assert.deepEqual(claimSessions(), [PARENT]);
});

// #5774 negative control: once the parent's record no longer names the app the attempt opened,
// the bound close finds no hold and ends the app the attempt itself activated.
test('an attempt close ends the app once the parent no longer names it (#5774)', async () => {
  const { sessionStore } = setup();
  const root = mkdtempForTestSync('agent-device-attempt-parent-renamed-');
  const { run } = harness(sessionStore);
  await openParent(run, root, 'parent-open', 'com.example.demo');
  // The parent moves to another app: its record no longer names the demo app.
  const parentReopen = await run({
    command: 'open',
    session: PARENT,
    positionals: ['com.example.other'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'parent-open-other' },
  });
  assert.equal(parentReopen?.ok, true, JSON.stringify(parentReopen));
  const captured = sessionStore.lookup(PARENT) as SessionRef;

  // The attempt borrows the parent and opens the demo app, which the parent no longer names.
  const attemptOpen = await run({
    command: 'open',
    session: ATTEMPT,
    positionals: ['com.example.demo'],
    flags: { platform: 'android' },
    meta: { cwd: root, requestId: 'attempt-parent-renamed-open' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(attemptOpen?.ok, true, JSON.stringify(attemptOpen));

  // The bound close finds no parent hold on the demo app: the attempt ends the app it opened.
  const close = await run({
    command: 'close',
    session: ATTEMPT,
    positionals: [],
    flags: {},
    meta: { cwd: root, requestId: 'attempt-parent-renamed-close' },
    internal: { testAttemptParent: captured },
  });
  assert.equal(close?.ok, true, JSON.stringify(close));
  assert.deepEqual(dispatchedAppCloses(), [['com.example.demo']]);
  assert.deepEqual(claimSessions(), [PARENT]);
});
