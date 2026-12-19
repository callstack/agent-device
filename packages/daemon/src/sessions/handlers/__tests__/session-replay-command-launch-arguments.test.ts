import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi, beforeEach } from 'vitest';
import { OPEN_LAUNCH_ARGUMENTS_SUBJECT } from '@agent-device/contracts/application-lifecycle-runtime';
import {
  unavailableFact,
  PLATFORM_RUNTIME_REASONS,
  type RuntimeFacts,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createScreenRecordingAdmissionLedger } from '@agent-device/capture-kit/screen-recording-admission-ledger';
import {
  createLiveTestHostEnvironment,
  createTestHostEnvironment,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { SessionStore } from '../../../core/session-store.ts';
import type { DaemonInvokeFn, DaemonRequest } from '../../../core/daemon-request.ts';
import { LeaseRegistry } from '../../../resources/lease-registry.ts';
import { maestroScriptSourceBundleFor } from '../../../__tests__/support/replay-script-source-fixture.ts';
import { makeIosSession } from '../../../__tests__/support/session-factories.ts';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { platformResourceCleanupFixture } from '../../../__tests__/support/platform-resource-cleanup-fixture.ts';
import { withTestSessionLock } from '../../../__tests__/support/handlers/session-command-harness.ts';
import {
  platformRequestScopeFixture,
  unavailableBindDevice,
  unavailableBindExactDevice,
} from '../../../__tests__/support/unavailable-device-runtime-gateway.ts';
import { handleReplayCommand, handleReplayTestCommand } from '../session-replay-command.ts';
import type { SessionCommandParams } from '../session-command-input.ts';

// The device the request resolution answers for: an explicit platform with no session still
// resolves the device its first launch would reach, through this one deterministic answer.
vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    resolveTargetDevice: vi.fn(async () => ({
      platform: 'apple',
      appleOs: 'ios',
      id: 'revyl:ios:lease-1',
      name: 'Revyl ios run-1',
      kind: 'simulator',
      target: 'mobile',
      booted: true,
    })),
  };
});

import { resolveTargetDevice } from '@agent-device/device-selection/dispatch-resolve';

beforeEach(() => {
  vi.mocked(resolveTargetDevice).mockClear();
});

// A failure capture must never reach a device: the refusal it captures happens before any dispatch.
vi.mock('../../../core/snapshot-interactor-capture.ts', () => ({
  captureSnapshotWithInteractor: vi.fn(async () => {
    throw new Error('a refused launch must not capture');
  }),
}));

const REFUSAL = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl launches an app without arguments; open a deep link instead.',
);

/** The facts shape Revyl declares for a live session: launches serve, arguments refuse. */
function factsFor(
  openApplication: RuntimeFacts<PlatformRuntimeOperations>['operations']['openApplication'],
) {
  return {
    device: { family: 'apple', kind: 'simulator', providerMode: 'provider-runtime' },
    operations: { openApplication },
  } as unknown as RuntimeFacts<PlatformRuntimeOperations>;
}

const REFUSING_LAUNCH_ARGUMENT_FACTS = factsFor({
  available: true,
  subjects: { [OPEN_LAUNCH_ARGUMENTS_SUBJECT]: REFUSAL },
});

const SERVING_LAUNCH_FACTS = factsFor({ available: true });

function launchAppFlow(spelling: 'arguments' | 'launchArguments'): string {
  return [
    'appId: com.example.app',
    '---',
    '- launchApp:',
    '    appId: com.example.app',
    '    clearState: true',
    '    permissions:',
    '      camera: allow',
    `    ${spelling}:`,
    '      - --seed',
    "      - '7'",
    '',
  ].join('\n');
}

const NO_ARGUMENTS_FLOW = [
  'appId: com.example.app',
  '---',
  '- launchApp:',
  '    appId: com.example.app',
  '    clearState: true',
  '    permissions:',
  '      camera: allow',
  '',
].join('\n');

type CapturedCall = { command: string; positionals?: string[]; flags?: Record<string, unknown> };

function recordingInvoke(calls: CapturedCall[]): DaemonInvokeFn {
  return (async (req) => {
    calls.push({ command: req.command, positionals: req.positionals, flags: req.flags as never });
    if (req.command === 'snapshot') return { ok: true, data: { createdAt: 0, nodes: [] } };
    return { ok: true, data: {} };
  }) as DaemonInvokeFn;
}

async function runReplayHandler(params: {
  flow: string;
  facts: RuntimeFacts<PlatformRuntimeOperations>;
  calls: CapturedCall[];
}) {
  const root = mkdtempForTestSync('agent-device-maestro-launch-arguments-');
  const flowPath = path.join(root, 'flow.yaml');
  fs.writeFileSync(flowPath, params.flow);
  // No session is published: the run's first command is the launch itself.
  const sessionStore = new SessionStore(
    path.join(root, 'sessions'),
    createLiveTestHostEnvironment(),
  );
  const req = {
    token: 'test-token',
    session: 's',
    command: 'replay',
    positionals: [flowPath],
    flags: {
      platform: 'ios',
      replayBackend: 'maestro',
      replayScriptSource: await maestroScriptSourceBundleFor(flowPath),
    },
    meta: { requestId: 'req-maestro-launch-arguments' },
  } as unknown as DaemonRequest;
  const { facts } = params;
  const response = await handleReplayCommand({
    requestScope: platformRequestScopeFixture(),
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req,
    sessionName: 's',
    logPath: path.join(root, 'daemon.log'),
    sessionStore,
    invoke: recordingInvoke(params.calls),
    inspectFacts: async () => facts,
    bindDevice: unavailableBindDevice,
    leaseRegistry: new LeaseRegistry(),
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained' as const, reason: 'test' }),
  } as unknown as SessionCommandParams);
  if (!response) throw new Error('Expected a replay response');
  return response;
}

describe.each(['arguments', 'launchArguments'] as const)(
  'the production replay route refuses launch arguments (%s) before any dispatch',
  (spelling) => {
    test('a refusing owner stops the first launch with zero dispatches', async () => {
      const calls: CapturedCall[] = [];
      const response = await runReplayHandler({
        flow: launchAppFlow(spelling),
        facts: REFUSING_LAUNCH_ARGUMENT_FACTS,
        calls,
      });

      // The step fails as a replay divergence whose cause is the owner's typed refusal.
      expect(response.ok).toBe(false);
      if (response.ok) return;
      expect(response.error.code).toBe('REPLAY_DIVERGENCE');
      expect(response.error.details?.reason).toBe('unsupported-provider-mode');
      expect(String(response.error.message)).toContain(
        'Maestro launch arguments are not supported',
      );
      // Zero mutations and zero opens: no settings and no open ever reached the device.
      expect(calls).toEqual([]);
    });
  },
);

test('an accepting owner keeps the full sequence through the same route', async () => {
  const calls: CapturedCall[] = [];
  const response = await runReplayHandler({
    flow: launchAppFlow('launchArguments'),
    facts: SERVING_LAUNCH_FACTS,
    calls,
  });

  expect(response.ok).toBe(true);
  expect(calls.map(({ command }) => command)).toEqual(['settings', 'settings', 'open']);
  expect(calls[0]?.positionals).toEqual(['clear-app-state', 'com.example.app']);
  expect(calls[1]?.positionals).toEqual(['permission', 'grant', 'camera']);
  expect(calls[2]?.command).toBe('open');
  // The clear rode the settings step, so the open carries the arguments without the clear flag.
  expect(calls[2]?.flags).toMatchObject({ launchArgs: ['--seed', '7'] });
  expect(calls[2]?.flags).not.toMatchObject({ clearAppState: true });
});

test('a launch without arguments never reads the capability', async () => {
  const calls: CapturedCall[] = [];
  const inspected: string[] = [];
  const root = mkdtempForTestSync('agent-device-maestro-launch-arguments-noargs-');
  const flowPath = path.join(root, 'flow.yaml');
  fs.writeFileSync(flowPath, NO_ARGUMENTS_FLOW);
  const sessionStore = new SessionStore(
    path.join(root, 'sessions'),
    createLiveTestHostEnvironment(),
  );
  const req = {
    token: 'test-token',
    session: 's',
    command: 'replay',
    positionals: [flowPath],
    flags: {
      platform: 'ios',
      replayBackend: 'maestro',
      replayScriptSource: await maestroScriptSourceBundleFor(flowPath),
    },
    meta: { requestId: 'req-maestro-launch-arguments-noargs' },
  } as unknown as DaemonRequest;
  const response = await handleReplayCommand({
    requestScope: platformRequestScopeFixture(),
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req,
    sessionName: 's',
    logPath: path.join(root, 'daemon.log'),
    sessionStore,
    invoke: recordingInvoke(calls),
    inspectFacts: async (_device: DeviceInfo, requested: readonly string[] | undefined) => {
      inspected.push(JSON.stringify(requested));
      return REFUSING_LAUNCH_ARGUMENT_FACTS;
    },
    bindDevice: unavailableBindDevice,
    leaseRegistry: new LeaseRegistry(),
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained' as const, reason: 'test' }),
  } as unknown as SessionCommandParams);
  if (!response) throw new Error('Expected a replay response');

  expect(response.ok).toBe(true);
  expect(calls.map(({ command }) => command)).toEqual(['settings', 'settings', 'open']);
  // Even a refusing owner cannot matter: the capability read never ran.
  expect(inspected).toEqual([]);
});

test('the sessionless probe resolves under the dispatch flags: outer selection preserved, request-only fields dropped', async () => {
  const calls: CapturedCall[] = [];
  const root = mkdtempForTestSync('agent-device-maestro-launch-arguments-composition-');
  const flowPath = path.join(root, 'flow.yaml');
  fs.writeFileSync(flowPath, launchAppFlow('arguments'));
  const sessionStore = new SessionStore(
    path.join(root, 'sessions'),
    createLiveTestHostEnvironment(),
  );
  // The request names a device selector the launch envelope merges, and a lease flag the
  // envelope drops: the dispatch resolves under the merged flags, and so must the probe.
  const req = {
    token: 'test-token',
    session: 's',
    command: 'replay',
    positionals: [flowPath],
    flags: {
      platform: 'ios',
      replayBackend: 'maestro',
      udid: 'requested-udid',
      leaseProvider: 'revyl',
      replayScriptSource: await maestroScriptSourceBundleFor(flowPath),
    },
    meta: { requestId: 'req-maestro-launch-arguments-composition' },
  } as unknown as DaemonRequest;
  const response = await handleReplayCommand({
    requestScope: platformRequestScopeFixture(),
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req,
    sessionName: 's',
    logPath: path.join(root, 'daemon.log'),
    sessionStore,
    invoke: recordingInvoke(calls),
    inspectFacts: async () => SERVING_LAUNCH_FACTS,
    bindDevice: unavailableBindDevice,
    leaseRegistry: new LeaseRegistry(),
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained' as const, reason: 'test' }),
  } as unknown as SessionCommandParams);
  if (!response) throw new Error('Expected a replay response');

  expect(response.ok).toBe(true);
  expect(calls.map(({ command }) => command)).toEqual(['settings', 'settings', 'open']);
  const flags = vi.mocked(resolveTargetDevice).mock.calls.at(-1)?.[0] as
    | { platform?: string; udid?: string; noRecord?: boolean; leaseProvider?: string }
    | undefined;
  // The outer selection the envelope merges upstream of the probe, and the launch's own fields.
  expect(flags?.udid).toBe('requested-udid');
  expect(flags?.platform).toBe('ios');
  expect(flags?.noRecord).toBe(true);
  // The request-only lease flag the dispatch's flags drop: the probe meets the same resolution.
  expect(flags?.leaseProvider).toBeUndefined();
});

test('the production suite route refuses the attempt with zero dispatches', async () => {
  const calls: CapturedCall[] = [];
  const root = mkdtempForTestSync('agent-device-maestro-launch-arguments-suite-');
  const flowPath = path.join(root, '01-flow.yaml');
  fs.writeFileSync(flowPath, launchAppFlow('arguments'));
  const sessionStore = new SessionStore(
    path.join(root, 'sessions'),
    createLiveTestHostEnvironment(),
  );
  const req = {
    token: 'test-token',
    session: 'suite',
    command: 'test',
    positionals: [flowPath],
    flags: {
      platform: 'ios',
      replayBackend: 'maestro',
      artifactsDir: path.join(root, 'artifacts'),
      replayScriptSources: [await maestroScriptSourceBundleFor(flowPath)],
    },
    meta: { requestId: 'req-maestro-launch-arguments-suite' },
  } as unknown as DaemonRequest;

  const response = await handleReplayTestCommand({
    host: createTestHostEnvironment(),
    req,
    sessionName: 'suite',
    logPath: path.join(root, 'daemon.log'),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    invoke: recordingInvoke(calls),
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained' as const, reason: 'test' }),
    bindDevice: unavailableBindDevice,
    bindExactDevice: unavailableBindExactDevice,
    inspectFacts: async () => REFUSING_LAUNCH_ARGUMENT_FACTS,
    screenRecordingAdmissionLedger: createScreenRecordingAdmissionLedger(),
    requestScope: platformRequestScopeFixture(),
    retainDeviceExecutionLock: async () => {},
    throwIfCanceled: () => {},
    platformResourceCleanup: platformResourceCleanupFixture(),
    withSessionExecutionLock: withTestSessionLock,
  } as unknown as SessionCommandParams);

  // The attempt fails with the owner's refusal; no step of it ever dispatched.
  expect(calls).toEqual([]);
  expect(response?.ok).toBe(true);
  if (response?.ok !== true) return;
  const data = response.data as {
    executed?: number;
    passed?: number;
    failures?: Array<{
      error: { code?: string; message?: string; details?: Record<string, unknown> };
    }>;
  };
  expect(data.executed).toBe(1);
  expect(data.passed).toBe(0);
  const failure = data.failures?.[0];
  expect(failure?.error.code).toBe('REPLAY_DIVERGENCE');
  expect(failure?.error.details?.reason).toBe('unsupported-provider-mode');
  expect(String(failure?.error.message)).toContain('Maestro launch arguments are not supported');
});

const SUITE_DEVICE: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'suite-device',
  name: 'Suite session device',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

const ATTEMPT_DEVICE: DeviceInfo = {
  ...SUITE_DEVICE,
  id: 'attempt-device',
  name: 'Attempt session device',
};

test('a suite attempt consults its own session device, not the suite session device', async () => {
  const calls: CapturedCall[] = [];
  const consulted: string[] = [];
  const root = mkdtempForTestSync('agent-device-maestro-launch-arguments-attempt-');
  const flowPath = path.join(root, '01-flow.yaml');
  fs.writeFileSync(flowPath, launchAppFlow('arguments'));
  const sessionStore = new SessionStore(
    path.join(root, 'sessions'),
    createLiveTestHostEnvironment(),
  );
  // The scheduler names an attempt `${suite}:test:${invocationId}:${case}-${slug}:attempt-${n}`
  // from the request id and file name below; the attempt session is the one the launch runs on.
  const attemptSessionName = 'suite:test:req-suite-attempt-device:1-01-flow:attempt-1';
  sessionStore.publish('suite', makeIosSession('suite', { device: SUITE_DEVICE }));
  sessionStore.publish(
    attemptSessionName,
    makeIosSession(attemptSessionName, { device: ATTEMPT_DEVICE }),
  );
  const req = {
    token: 'test-token',
    session: 'suite',
    command: 'test',
    positionals: [flowPath],
    flags: {
      platform: 'ios',
      replayBackend: 'maestro',
      artifactsDir: path.join(root, 'artifacts'),
      replayScriptSources: [await maestroScriptSourceBundleFor(flowPath)],
    },
    meta: { requestId: 'req-suite-attempt-device' },
  } as unknown as DaemonRequest;

  const response = await handleReplayTestCommand({
    host: createTestHostEnvironment(),
    req,
    sessionName: 'suite',
    logPath: path.join(root, 'daemon.log'),
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    invoke: recordingInvoke(calls),
    reconcileOrphanedDeviceClaim: async () => ({ status: 'retained' as const, reason: 'test' }),
    bindDevice: unavailableBindDevice,
    bindExactDevice: unavailableBindExactDevice,
    // Only the attempt's device refuses arguments; the suite session's device serves them.
    inspectFacts: async (device: DeviceInfo, requested: readonly string[] | undefined) => {
      if (requested?.includes('openApplication')) consulted.push(device.id);
      return device.id === ATTEMPT_DEVICE.id
        ? REFUSING_LAUNCH_ARGUMENT_FACTS
        : SERVING_LAUNCH_FACTS;
    },
    screenRecordingAdmissionLedger: createScreenRecordingAdmissionLedger(),
    requestScope: platformRequestScopeFixture(),
    retainDeviceExecutionLock: async () => {},
    throwIfCanceled: () => {},
    platformResourceCleanup: platformResourceCleanupFixture(),
    withSessionExecutionLock: withTestSessionLock,
  } as unknown as SessionCommandParams);

  // The attempt's launch consulted the attempt device and met its refusal with zero dispatches;
  // a probe bound to the suite session would have been served and dispatched mutations.
  expect(consulted).toContain(ATTEMPT_DEVICE.id);
  expect(consulted).not.toContain(SUITE_DEVICE.id);
  expect(calls).toEqual([]);
  expect(response?.ok).toBe(true);
});
