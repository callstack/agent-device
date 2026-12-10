import fs from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import { foregroundOwnerUnprovenError } from '@agent-device/contracts/snapshot-runtime';
import { inspectDeviceClaims } from '@agent-device/daemon-contracts/device-claims';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { daemonPlatformServicesFixture } from '../__tests__/support/platform-services-fixture.ts';
import { forwardingCreateCommandSurface } from '../__tests__/support/command-surface-fake.ts';
import { snapshotRuntimeFixture } from '../__tests__/support/snapshot-runtime-fixture.ts';
import {
  handleSnapshotCommands,
  iosSimulatorDevice,
  makeSession,
  makeSessionStore,
  snapshotRequest,
} from '../__tests__/support/handlers/snapshot-handler.fixtures.ts';
import type { BindDeviceRuntime } from '../core/request-runtime-binding.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionStore } from '../core/session-store.ts';

// A session-less snapshot resolves its device from the request flags; this suite has one simulator.
vi.mock('../core/request-device-resolution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/request-device-resolution.ts')>()),
  resolveRequestTargetDevice: vi.fn(async () => iosSimulatorDevice),
}));

vi.mock('../core/ios-app-session-hint.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/ios-app-session-hint.ts')>()),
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
) {
  return await handleSnapshotCommands({
    attachOwnership: {
      host: createTestHostEnvironment(),
      reconcileOrphanedDeviceClaim: async () => ({ status: 'retained', reason: 'test' }),
    },
    createCommandSurface: forwardingCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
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
});

test('snapshot-first with no session publishes one that holds the device claim', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'ios-attach-fresh';
  const runtime = attachRuntime(async () => ownerTree);

  const response = await snapshot(sessionStore, sessionName, runtime);

  expect(response?.ok).toBe(true);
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
