import fs from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  type CaptureSnapshotInput,
  foregroundOwnerUnprovenError,
  type SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import { inspectDeviceClaims } from '@agent-device/daemon-contracts/device-claims';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import {
  fakeCreateCommandSurface,
  forwardingCreateCommandSurface,
} from '../../../__tests__/support/command-surface-fake.ts';
import { snapshotRuntimeFixture } from '../../../__tests__/support/snapshot-runtime-fixture.ts';
import {
  androidDevice,
  handleSnapshotCommands,
  iosSimulatorDevice,
  makeSession,
  makeSessionStore,
  snapshotRequest,
} from '../../../__tests__/support/handlers/snapshot-handler.fixtures.ts';
import type { BindDeviceRuntime } from '../../../core/request-runtime-binding.ts';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import type { SessionStore } from '../../../core/session-store.ts';
import { resolveRequestTargetDevice } from '../../../core/request-device-resolution.ts';
import path from 'node:path';
import { authoringPublication } from '../../../__tests__/support/session-factories.ts';
import { handleSessionCommands } from '../../../__tests__/support/handlers/session-command-harness.ts';

// A session-less snapshot resolves its device from the request flags; this suite has one simulator.
vi.mock('../../../core/request-device-resolution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../core/request-device-resolution.ts')>()),
  resolveRequestTargetDevice: vi.fn(async () => iosSimulatorDevice),
}));

vi.mock('../../../core/ios-app-session-hint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../core/ios-app-session-hint.ts')>()),
  buildIosOpenCommandHint: vi.fn(async () => undefined),
}));

let claimsRoot: string;
let previousClaimsDir: string | undefined;

beforeEach(() => {
  claimsRoot = mkdtempForTestSync('agent-device-snapshot-first-attach-');
  previousClaimsDir = process.env.AGENT_DEVICE_CLAIMS_DIR;
  process.env.AGENT_DEVICE_CLAIMS_DIR = claimsRoot;
});

afterEach(() => {
  if (previousClaimsDir === undefined) delete process.env.AGENT_DEVICE_CLAIMS_DIR;
  else process.env.AGENT_DEVICE_CLAIMS_DIR = previousClaimsDir;
  fs.rmSync(claimsRoot, { recursive: true, force: true });
});

const ownerTree: SnapshotResult = {
  nodes: [{ index: 0, depth: 0, type: 'Button', label: 'Increment', hittable: true }],
  truncated: false,
  backend: 'xctest',
  producer: 'simulator-ax-bridge',
  foregroundOwnerApp: { bundleId: 'com.example.app' },
};

/** A runtime whose capture answers with `answer` and records every capture input. */
function attachRuntime(answer: (input: CaptureSnapshotInput) => Promise<SnapshotResult>) {
  const runtime = snapshotRuntimeFixture();
  const captures: CaptureSnapshotInput[] = [];
  const bindDevice: BindDeviceRuntime = async (device, use) => {
    const binding = await runtime.bindDevice(device, use);
    return {
      ...binding,
      operations: {
        ...binding.operations,
        captureSnapshot: async (input: CaptureSnapshotInput) => {
          captures.push(input);
          return await answer(input);
        },
      },
    } as typeof binding;
  };
  return { inspectFacts: runtime.inspectFacts, bindDevice, captures };
}

async function snapshot(
  sessionStore: SessionStore,
  sessionName: string,
  runtime: ReturnType<typeof attachRuntime>,
  options: Partial<Pick<DaemonRequest, 'flags' | 'internal'>> = {},
  platformServices = daemonPlatformServicesFixture(),
) {
  return await handleSnapshotCommands({
    attachOwnership: {
      host: createTestHostEnvironment(),
      reconcileOrphanedDeviceClaim: async () => ({ status: 'retained', reason: 'test' }),
    },
    createCommandSurface: forwardingCreateCommandSurface,
    platformServices,
    req: snapshotRequest(sessionName, 'snapshot', {
      flags: { platform: 'ios', udid: iosSimulatorDevice.id, ...options.flags },
      ...(options.internal ? { internal: options.internal } : {}),
    }),
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
  });
}

test('snapshot-first in an app-less session binds the proven owner with attached provenance', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-attach-appless';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));
  const runtime = attachRuntime(async () => ownerTree);

  const response = await snapshot(sessionStore, sessionName, runtime, {
    flags: { snapshotInteractiveOnly: true },
  });

  expect(response).toMatchObject({
    ok: true,
    data: { attachedAppBundleId: 'com.example.app' },
  });
  expect(runtime.captures).toEqual([
    expect.objectContaining({
      options: expect.objectContaining({ attachForegroundOwner: true, interactiveOnly: true }),
    }),
  ]);
  const session = sessionStore.get(sessionName);
  expect(session).toMatchObject({ appBundleId: 'com.example.app', appProvenance: 'attached' });
  expect(session?.actions.map((action) => [action.command, action.positionals])).toEqual([
    ['open', ['com.example.app']],
    ['snapshot', []],
  ]);
  // An app-less session that held no claim gains one, so the attached app is fenced like open's.
  expect(session?.deviceClaim).toBeDefined();
  expect(inspectDeviceClaims({ udid: iosSimulatorDevice.id }, process.env)[0]?.claim?.session).toBe(
    sessionName,
  );
});

test('snapshot-first with no session publishes one that holds the device claim', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-attach-fresh';
  const runtime = attachRuntime(async () => ownerTree);
  const ensureLocalDeviceReady = vi.fn(async () => true);

  const response = await snapshot(
    sessionStore,
    sessionName,
    runtime,
    {},
    daemonPlatformServicesFixture({ ensureLocalDeviceReady }),
  );

  expect(response?.ok).toBe(true);
  // Readiness may boot a simulator; an attach reads only a booted one and never runs it.
  expect(ensureLocalDeviceReady).not.toHaveBeenCalled();
  const session = sessionStore.get(sessionName);
  expect(session).toMatchObject({ appBundleId: 'com.example.app', appProvenance: 'attached' });
  expect(session?.deviceClaim).toBeDefined();
  expect(inspectDeviceClaims({ udid: iosSimulatorDevice.id }, process.env)[0]?.claim?.session).toBe(
    sessionName,
  );
});

test('an unproven owner keeps the app-session refusal, publishes nothing and releases its claim', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-attach-refused';
  const runtime = attachRuntime(async () => {
    throw foregroundOwnerUnprovenError('foreground-owner-not-an-app');
  });

  const response = await snapshot(sessionStore, sessionName, runtime);

  expect(response?.ok).toBe(false);
  if (response?.ok === false) {
    expect(response.error.code).toBe('SESSION_NOT_FOUND');
    expect(response.error.details?.reason).toBe('ios_app_session_required');
  }
  expect(sessionStore.get(sessionName)).toBeUndefined();
  expect(inspectDeviceClaims({ udid: iosSimulatorDevice.id }, process.env)).toEqual([]);
  // The refusal is answered for the pinned device; no second, ordinary capture runs.
  expect(runtime.captures).toHaveLength(1);
});

test('a request cancelled after the attach committed keeps the session and its claim', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-attach-commit-then-cancel';
  const runtime = attachRuntime(async () => ownerTree);
  // The request stays active until the snapshot publishes its session, then is cancelled.
  const sessionAuthorityActive = () => sessionStore.get(sessionName) === undefined;

  await expect(
    snapshot(sessionStore, sessionName, runtime, { internal: { sessionAuthorityActive } }),
  ).rejects.toMatchObject({ details: expect.objectContaining({ reason: 'request_canceled' }) });

  const claim = sessionStore.get(sessionName)?.deviceClaim;
  expect(claim).toBeDefined();
  expect(
    inspectDeviceClaims({ udid: iosSimulatorDevice.id }, process.env)[0]?.claim?.ownerToken,
  ).toBe(claim?.ownerToken);
});

test('only a direct snapshot attaches: an observe-only read and a ref scope never do', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-attach-ineligible';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));
  const runtime = attachRuntime(async () => ownerTree);

  await snapshot(sessionStore, sessionName, runtime, { flags: { snapshotScope: '@e1' } });
  await snapshot(sessionStore, sessionName, runtime, { internal: { observationOnly: true } });

  expect(runtime.captures.some((input) => input.options?.attachForegroundOwner)).toBe(false);
  expect(sessionStore.get(sessionName)?.appBundleId).toBeUndefined();
});

test('an armed recording saves exactly one targeted open for the attached app', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-attach-recording';
  const scriptPath = path.join(mkdtempForTestSync('agent-device-attach-script-'), 'flow.ad');
  // What `open --save-script <path>` with no app leaves: an armed, app-less session.
  sessionStore.publish(sessionName, {
    ...makeSession(sessionName, iosSimulatorDevice),
    scriptPublication: authoringPublication('armed', { path: scriptPath }),
  });
  const runtime = attachRuntime(async () => ownerTree);

  expect((await snapshot(sessionStore, sessionName, runtime))?.ok).toBe(true);
  const closed = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: { token: 't', session: sessionName, command: 'close', positionals: [], flags: {} },
    sessionName,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore,
    invoke: async () => ({ ok: true, data: {} }),
  });

  expect(closed?.ok).toBe(true);
  // The writer drops observation snapshots, so the attach's open is the step a replay runs (with
  // no composed snapshot) before whatever the session did next.
  const steps = fs
    .readFileSync(scriptPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('context '));
  expect(steps).toEqual(['open "com.example.app"', 'close']);
});

test('an ineligible session-less snapshot resolves its device once and never attaches', async () => {
  const sessionStore = makeSessionStore();
  const resolve = vi.mocked(resolveRequestTargetDevice);
  resolve.mockClear();
  resolve.mockResolvedValueOnce(androidDevice);
  const runtime = attachRuntime(async () => ({ ...ownerTree, foregroundOwnerApp: undefined }));

  const response = await snapshot(sessionStore, 'android-no-attach', runtime);

  expect(response?.ok).toBe(true);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(runtime.captures.some((input) => input.options?.attachForegroundOwner)).toBe(false);
});

test('an attach into an existing session cancelled after its commit keeps the app and claim', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-attach-existing-commit-then-cancel';
  sessionStore.publish(sessionName, makeSession(sessionName, iosSimulatorDevice));
  const runtime = attachRuntime(async () => ownerTree);
  // Active until the one update binds the app, then cancelled.
  const sessionAuthorityActive = () => sessionStore.get(sessionName)?.appBundleId === undefined;

  await expect(
    snapshot(sessionStore, sessionName, runtime, { internal: { sessionAuthorityActive } }),
  ).rejects.toMatchObject({ details: expect.objectContaining({ reason: 'request_canceled' }) });

  const session = sessionStore.get(sessionName);
  expect(session).toMatchObject({ appBundleId: 'com.example.app', appProvenance: 'attached' });
  expect(
    inspectDeviceClaims({ udid: iosSimulatorDevice.id }, process.env)[0]?.claim?.ownerToken,
  ).toBe(session?.deviceClaim?.ownerToken);
});
