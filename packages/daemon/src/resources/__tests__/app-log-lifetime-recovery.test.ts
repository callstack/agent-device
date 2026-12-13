import { appLogResourceStore } from '@agent-device/capture-kit/app-log-durable-resource';
import { recoverAppLogResourcesAfterDaemonLock } from '@agent-device/capture-kit/app-log-resource-recovery';
import {
  createDurableResourceEnvelope,
  createPidScopedAppLogRuntimeOwner,
  encodeDurableDescriptor,
} from '@agent-device/capture-kit';
import { decodeAppLogLifetimeId } from '@agent-device/capture-kit/app-log-lifetime-id';
import type {
  AppLogProcessMarker,
  AppLogRuntimeHost,
  AppLogSessionArtifacts,
} from '@agent-device/contracts/app-log-runtime';
import type { DurableDescriptorCodec } from '@agent-device/contracts/durable-resource-envelope';
import {
  type DeviceRuntimeGateway,
  localRuntimeOwner,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import {
  createOwnerScopedDeviceClaimReconciler,
  inspectDeviceClaimRecovery,
} from '@agent-device/daemon-contracts/device-claim-recovery';
import type { DeviceClaim } from '@agent-device/daemon-contracts/device-claims';
import { resolveAppLogSessionArtifacts } from '@agent-device/daemon-contracts/session-artifact-paths';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createLiveTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import path from 'node:path';
import { expect, test } from 'vitest';
import { SessionStore } from '../../core/session-store.ts';

const SESSION = 'default';
const device: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
};
const scope = {
  signal: new AbortController().signal,
  diagnostics: { emit: () => {} },
  progress: { report: () => {} },
};

// A daemon crash during `logs start` leaves only the durable record and the PID marker. Recovery
// runs with an empty session store, so it must derive the stream's paths from the record alone.
test('startup recovery cleans a lifetime-scoped app-log stream after the in-memory session is gone', async () => {
  const sessionsDir = path.join(mkdtempForTestSync('app-log-lifetime-recovery-'), 'sessions');
  const processes = processFixture();
  const { resourcePath, pidPath } = await startStreamThenCrash(sessionsDir, processes);
  expect(new SessionStore(sessionsDir, createLiveTestHostEnvironment()).lookup(SESSION)).toBe(
    undefined,
  );

  const result = await recoverAppLogResourcesAfterDaemonLock({
    sessionsDir,
    gateway: gatewayFor(daemonArtifacts(sessionsDir), processes),
    scope,
  });

  expect(result).toEqual({ scanned: 1, recovered: 1, retained: 0 });
  expect(processes.terminated).toEqual([pidPath]);
  expect(appLogResourceStore.read(resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed' },
  });
});

test('startup recovery still cleans an address-scoped record written before lifetime scoping', async () => {
  const sessionsDir = path.join(mkdtempForTestSync('app-log-legacy-recovery-'), 'sessions');
  const processes = processFixture();
  const legacy = resolveAppLogSessionArtifacts(sessionsDir, SESSION, undefined);
  processes.publish(legacy.pidPath);
  const resourcePath = appLogResourceStore.resolvePath(path.join(sessionsDir, SESSION));
  appLogResourceStore.write(
    resourcePath,
    createDurableResourceEnvelope({
      resourceKind: 'app-log',
      sessionId: SESSION,
      device: { id: device.id, family: 'android', kind: device.kind, target: device.target },
      owner: localRuntimeOwner('android'),
      fence: { token: 'fence', generation: 1 },
      lifecycle: 'open',
      descriptor: encodeDurableDescriptor(codec, { transport: 'test-local', ...legacy }),
    }),
  );

  const result = await recoverAppLogResourcesAfterDaemonLock({
    sessionsDir,
    gateway: gatewayFor(daemonArtifacts(sessionsDir), processes),
    scope,
  });

  expect(result).toEqual({ scanned: 1, recovered: 1, retained: 0 });
  expect(processes.terminated).toEqual([legacy.pidPath]);
});

test('owner-scoped claim recovery cleans a dead owner lifetime-scoped app-log stream', async () => {
  const stateDir = mkdtempForTestSync('app-log-lifetime-claim-');
  const sessionsDir = path.join(stateDir, 'sessions');
  const processes = processFixture();
  const { resourcePath, pidPath } = await startStreamThenCrash(sessionsDir, processes);
  const reconcile = createOwnerScopedDeviceClaimReconciler({
    scope,
    trackDisposal: () => {},
    beforeGateway: inspectDeviceClaimRecovery,
    composeGateway: (input) => gatewayFor(input.resolveSessionArtifacts, processes),
  });

  expect(await reconcile(deadOwnerClaim(stateDir))).toEqual({ status: 'reconciled' });
  expect(processes.terminated).toEqual([pidPath]);
  expect(appLogResourceStore.read(resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed' },
  });
});

type TestDescriptor = Readonly<{
  transport: 'test-local';
  outputPath: string;
  pidPath: string;
  lifetimeId?: string;
}>;

const codec: DurableDescriptorCodec<TestDescriptor, 'app-log'> = {
  resourceKind: 'app-log',
  version: 1,
  encode: (descriptor) => ({ ...descriptor }),
  decode: (body) => {
    const lifetime = decodeAppLogLifetimeId(body.lifetimeId);
    return typeof body.outputPath === 'string' && typeof body.pidPath === 'string' && lifetime
      ? {
          status: 'decoded',
          descriptor: {
            transport: 'test-local',
            outputPath: body.outputPath,
            pidPath: body.pidPath,
            ...lifetime,
          },
        }
      : { status: 'invalid', message: 'invalid test descriptor' };
  },
};

type ResolveArtifacts = (
  sessionId: string,
  lifetimeId: string | undefined,
) => AppLogSessionArtifacts;

/** The resolver the daemon composes for startup recovery. */
function daemonArtifacts(sessionsDir: string): ResolveArtifacts {
  return (sessionId, lifetimeId) =>
    resolveAppLogSessionArtifacts(sessionsDir, sessionId, lifetimeId);
}

async function startStreamThenCrash(sessionsDir: string, processes: ProcessFixture) {
  const liveStore = new SessionStore(sessionsDir, createLiveTestHostEnvironment());
  const ref = liveStore.publish(SESSION, {
    name: SESSION,
    device,
    createdAt: Date.now(),
    actions: [],
  });
  const binding = await runtimeOwner(daemonArtifacts(sessionsDir), processes).bind({
    device,
    intent: { kind: 'ordinary' },
    scope,
  });
  const pidPath = liveStore.resolveAppLogPidPath(ref);
  const started = await binding.operations.appLogStart!({
    sessionId: SESSION,
    lifetimeId: ref.lifetime.journalId,
    appBundleId: 'com.example.app',
    outputPath: liveStore.resolveAppLogPath(ref),
    pidPath,
    fence: { token: 'fence', generation: 1 },
  });
  const resourcePath = appLogResourceStore.resolvePath(liveStore.resolveSessionDir(SESSION));
  appLogResourceStore.write(resourcePath, started.envelope);
  return { resourcePath, pidPath };
}

function runtimeOwner(resolveSession: ResolveArtifacts, processes: ProcessFixture) {
  const host: AppLogRuntimeHost = {
    appleTools: {
      isXcrunAvailable: async () => false,
      run: async () => {
        throw new Error('unused');
      },
    },
    toolchains: { prepare: async () => {} },
    artifacts: { resolveSession },
    commands: {
      which: async () => undefined,
      run: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    outputs: {
      openAppend: async () => ({ write: async () => {}, [Symbol.asyncDispose]: async () => {} }),
      readTail: async () => '',
    },
    processTransports: {
      resolve: async () => ({ mode: 'local', start: processes.host.start }),
    },
    processes: processes.host,
    clock: { now: () => 10, sleep: waitForAbort },
  };
  return createPidScopedAppLogRuntimeOwner(host, {
    family: 'android',
    backend: 'android',
    codec,
    label: 'Test',
    startUnavailableHint: 'No app-log transport.',
    cleanupFailureMessage: 'cleanup failed',
    doctor: async () => ({ backend: 'android', checks: {}, notes: [] }),
    process: async () => ({
      resolvePid: async () => '123',
      command: (pid) => ({ kind: 'android-adb', serial: device.id, args: ['logcat', pid] }),
    }),
    descriptor: ({ artifacts, lifetimeId }) => ({
      transport: 'test-local' as const,
      ...artifacts,
      lifetimeId,
    }),
    envelope: ({ input, device: selected, owner, descriptor }) =>
      createDurableResourceEnvelope({
        resourceKind: 'app-log',
        sessionId: input.sessionId,
        device: {
          id: selected.id,
          family: 'android',
          kind: selected.kind,
          target: selected.target,
        },
        owner,
        fence: input.fence,
        lifecycle: 'open',
        descriptor: encodeDurableDescriptor(codec, descriptor),
      }),
  });
}

function gatewayFor(
  resolveSession: ResolveArtifacts,
  processes: ProcessFixture,
): DeviceRuntimeGateway<PlatformRuntimeOperations> {
  const owner = runtimeOwner(resolveSession, processes);
  return {
    inspectFacts: async (selected: DeviceInfo) => await owner.inspectFacts(selected),
    bind: async (request: Parameters<typeof owner.bind>[0]) => await owner.bind(request),
    shutdown: async () => {},
  } as unknown as DeviceRuntimeGateway<PlatformRuntimeOperations>;
}

type ProcessFixture = ReturnType<typeof processFixture>;

/** PID markers on "disk", shared by the crashed daemon and the one that recovers after it. */
function processFixture() {
  const markers = new Map<string, AppLogProcessMarker>();
  const terminated: string[] = [];
  const markerPathOf = (marker: AppLogProcessMarker) =>
    [...markers].find(([, value]) => value === marker)?.[0];
  const publish = (markerPath: string): AppLogProcessMarker => {
    const marker = { pid: 4242 + markers.size, startTime: 'start', command: 'adb logcat' };
    markers.set(markerPath, marker);
    return marker;
  };
  const host: AppLogRuntimeHost['processes'] = {
    start: async (request) => ({
      ...(request.markerPath ? { marker: publish(request.markerPath) } : {}),
      wait: new Promise(() => {}),
      terminate: async () => {},
      [Symbol.asyncDispose]: async () => {},
    }),
    readMarker: async (markerPath) => {
      const marker = markers.get(markerPath);
      return marker ? { status: 'decoded', marker } : { status: 'missing' };
    },
    clearMarker: async (markerPath) => {
      markers.delete(markerPath);
    },
    inspect: async (marker) => (markerPathOf(marker) ? 'owned-alive' : 'missing'),
    terminate: async (marker) => {
      const markerPath = markerPathOf(marker);
      if (!markerPath) return 'already-missing';
      terminated.push(markerPath);
      return 'terminated';
    },
  };
  return { host, publish, terminated };
}

function deadOwnerClaim(stateDir: string): DeviceClaim {
  return {
    schemaVersion: 3,
    claimOwnerKind: 'open-session',
    deviceKey: `local:android:none:${device.id}`,
    device: {
      family: 'android',
      id: device.id,
      name: device.name,
      kind: 'emulator',
      target: 'mobile',
    },
    session: SESSION,
    workspace: '/worktrees/dead-owner',
    stateDir,
    ownerPid: 999_999_999,
    ownerStartTime: 'dead-start',
    ownerToken: 'dead-owner-token',
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

async function waitForAbort(_milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    signal?.addEventListener('abort', () => resolve(), { once: true });
  });
}
