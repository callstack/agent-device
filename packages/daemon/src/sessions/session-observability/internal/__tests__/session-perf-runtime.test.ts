import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { PendingTransferGuard } from '@agent-device/contracts/async-lifecycle';
import { applicationLifecycleOperationFacts } from '@agent-device/contracts/application-lifecycle-runtime';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import {
  PERF_SUPPORT,
  perfRuntimeOperationFacts,
  type PerfNativeCaptureLiveHandle,
  type PerfRuntimeOperations,
} from '@agent-device/contracts/perf-runtime';
import {
  localRuntimeOwner,
  narrowDeviceBinding,
  providerRuntimeOwner,
  type RuntimeOperationFact,
  type RuntimeOwnerRef,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { perfCaptureDurableResource } from '@agent-device/capture-kit/perf-capture-session-resource';
import { deviceIdentity } from '@agent-device/kernel/device';
import { makeAndroidSession } from '../../../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../../../__tests__/support/store-factory.ts';
import {
  unavailableDeploymentSnapshotAndShutdownOperationFacts,
  bindTestCommandHost,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import { createPerfCaptureAdmissionLedger } from '@agent-device/capture-kit/perf-capture-admission-ledger';
import type {
  BindDeviceRuntime,
  BindExactDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../../core/request-runtime-binding.ts';
import { handleSessionObservabilityCommands } from '../session-observability.ts';

bindTestCommandHost();

const available = Object.freeze({ available: true as const });
const unavailable = Object.freeze({
  available: false as const,
  reason: 'owner-capability-missing' as const,
});

test('perf requires an active session', async () => {
  const sessionStore = makeSessionStore();
  const response = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'default',
      command: 'perf',
      positionals: [],
      flags: {},
    },
    sessionName: 'default',
    sessionStore,
  });

  assert.ok(response);
  assert.equal(response.ok, false);
  if (!response.ok) {
    assert.equal(response.error.code, 'SESSION_NOT_FOUND');
  }
});

test('perf frames admits and binds only the selected runtime operation', async () => {
  const sessionStore = makeStore();
  const perfFrames = vi.fn(async (_input: Parameters<PerfRuntimeOperations['perfFrames']>[0]) => ({
    metric: { available: true, fps: 59.8 },
    sampling: { method: 'fixture' },
  }));
  const runtime = createPerfRuntime({ perfFrames });

  const response = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    req: { token: 't', session: 'android', command: 'perf', positionals: ['frames'] },
    sessionName: 'android',
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    perfCaptureAdmissionLedger: createPerfCaptureAdmissionLedger(),
  });

  assert.equal(response?.ok, true, JSON.stringify(response));
  assert.deepEqual(runtime.uses, [['perfFrames']]);
  assert.equal(perfFrames.mock.calls[0]?.[0].appId, 'com.example.app');
  assert.deepEqual(response?.data?.metrics, { fps: { available: true, fps: 59.8 } });
});

test('perf memory projects an unavailable provider metric without failing the request', async () => {
  const sessionStore = makeStore();
  const perfMemorySample = vi.fn(
    async (_input: Parameters<PerfRuntimeOperations['perfMemorySample']>[0]) => ({
      metric: {
        available: false,
        reason: 'Remote Android ADB executor is unavailable',
        error: { details: { metric: 'memory' } },
      },
      sampling: { method: 'provider-adb' },
    }),
  );
  const runtime = createPerfRuntime({ perfMemorySample });

  const response = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'android',
      command: 'perf',
      positionals: ['memory', 'sample'],
    },
    sessionName: 'android',
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    perfCaptureAdmissionLedger: createPerfCaptureAdmissionLedger(),
  });

  assert.equal(response?.ok, true, JSON.stringify(response));
  assert.deepEqual(runtime.uses, [['perfMemorySample']]);
  assert.equal(perfMemorySample.mock.calls[0]?.[0].appId, 'com.example.app');
  assert.deepEqual(
    (response?.data as { metrics?: Record<string, unknown> } | undefined)?.metrics?.memory,
    {
      available: false,
      reason: 'Remote Android ADB executor is unavailable',
      error: { details: { metric: 'memory' } },
    },
  );
});

test('perf refuses from owner facts before binding', async () => {
  const sessionStore = makeStore();
  const runtime = createPerfRuntime({}, unavailable);
  const response = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    req: { token: 't', session: 'android', command: 'perf', positionals: ['memory', 'sample'] },
    sessionName: 'android',
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    perfCaptureAdmissionLedger: createPerfCaptureAdmissionLedger(),
  });

  assert.equal(response?.ok, false);
  assert.deepEqual(runtime.uses, []);
  if (response && !response.ok) {
    assert.equal(response.error.code, 'UNSUPPORTED_OPERATION');
    assert.equal(response.error.details?.reason, 'owner-capability-missing');
    assert.equal(response.error.details?.supportedOn, undefined);
    assert.equal(response.error.hint, undefined);
  }
});

test.each([
  [
    ['frames'],
    'perf frames is available on local iOS, local tvOS, macOS, local Android, HarmonyOS, and Limrun Android.',
    PERF_SUPPORT.perfFrames,
  ],
  [
    ['memory', 'snapshot'],
    'perf memory snapshot is available on local iOS, local tvOS, macOS, local Android, HarmonyOS, Limrun Android, and Limrun iOS.',
    PERF_SUPPORT.perfMemorySnapshot,
  ],
  [
    ['trace', 'start', 'perfetto'],
    'perf trace start is available on local iOS, local tvOS, macOS, and local Android.',
    PERF_SUPPORT.perfNativeCaptureStart,
  ],
] as const)('a provider refusal of %j names where it runs', async (positionals, where, targets) => {
  const sessionStore = makeStore();
  const refused = Object.freeze({
    available: false as const,
    reason: 'unsupported-provider-mode' as const,
    hint: 'This provider does not expose performance data.',
  });
  const runtime = createPerfRuntime({}, refused);
  const response = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    req: {
      token: 't',
      session: 'android',
      command: 'perf',
      positionals: [...positionals],
    },
    sessionName: 'android',
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    perfCaptureAdmissionLedger: createPerfCaptureAdmissionLedger(),
  });

  assert.ok(response && !response.ok);
  assert.equal(response.error.code, 'UNSUPPORTED_OPERATION');
  assert.deepEqual(response.error.details, {
    reason: 'unsupported-provider-mode',
    supportedOn: targets,
  });
  assert.equal(response.error.hint, `This provider does not expose performance data. ${where}`);
  assert.deepEqual(runtime.uses, []);
});

test('perf native capture is adopted durably and stop uses the live handle without rebinding', async () => {
  const sessionStore = makeStore();
  const device = sessionStore.get('android')!.device;
  const finish = vi.fn(async () => ({
    status: 'completed' as const,
    result: {
      kind: 'xctrace',
      mode: 'trace',
      state: 'stopped',
      outPath: '/tmp/app.trace',
    } as const,
  }));
  const handle: PerfNativeCaptureLiveHandle = {
    inspect: () => ({ kind: 'xctrace', mode: 'trace', state: 'running' }),
    setOutputPath: vi.fn(),
    finish,
    forceCleanup: async () => ({ status: 'cleaned' }),
    [Symbol.asyncDispose]: async () => {},
  };
  const perfNativeCaptureStart = vi.fn(
    async (input: Parameters<PerfRuntimeOperations['perfNativeCaptureStart']>[0]) => ({
      pendingHandle: new PendingTransferGuard(handle),
      envelope: createDurableResourceEnvelope({
        resourceKind: 'perf-capture',
        sessionId: input.sessionId,
        device: deviceIdentity(device),
        owner: localRuntimeOwner('android'),
        fence: input.fence,
        lifecycle: 'open',
        descriptor: { version: 1, body: { kind: 'fixture' } },
      }),
      response: {
        kind: 'xctrace',
        mode: 'trace',
        state: 'running',
        outPath: input.outPath,
      } as const,
    }),
  );
  const runtime = createPerfRuntime({ perfNativeCaptureStart });
  const common = {
    sessionName: 'android',
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    perfCaptureAdmissionLedger: createPerfCaptureAdmissionLedger(),
    throwIfCanceled: () => {},
  };

  const startResponse = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    ...common,
    req: {
      token: 't',
      session: 'android',
      command: 'perf',
      positionals: ['trace', 'start', 'xctrace'],
      flags: { out: '/tmp/app.trace' },
      meta: { clientArtifactPaths: { outPath: '/client/app.trace' } },
    },
  });
  assert.equal(startResponse?.ok, true, JSON.stringify(startResponse));
  assert.ok(sessionStore.get('android')?.perfCapture);
  assert.deepEqual(
    sessionStore.get('android')?.actions.map(({ command }) => command),
    ['perf'],
  );

  const wrongModeResponse = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    ...common,
    req: {
      token: 't',
      session: 'android',
      command: 'perf',
      positionals: ['cpu', 'profile', 'stop', 'xctrace'],
    },
  });
  assert.equal(wrongModeResponse?.ok, false);
  if (wrongModeResponse && !wrongModeResponse.ok) {
    assert.equal(
      wrongModeResponse.error.message,
      'No xctrace cpu-profile is active for this session.',
    );
  }
  assert.equal(finish.mock.calls.length, 0);
  assert.ok(sessionStore.get('android')?.perfCapture);
  assert.equal(sessionStore.get('android')?.actions.length, 1);

  const stopResponse = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    ...common,
    req: {
      token: 't',
      session: 'android',
      command: 'perf',
      positionals: ['trace', 'stop', 'xctrace'],
    },
  });
  assert.equal(stopResponse?.ok, true, JSON.stringify(stopResponse));
  if (stopResponse?.ok) assert.equal(stopResponse.data?.clientOutPath, '/client/app.trace');
  assert.equal(finish.mock.calls.length, 1);
  assert.deepEqual(runtime.uses, [['perfNativeCaptureStart']]);
  assert.equal(sessionStore.get('android')?.perfCapture, undefined);
  assert.deepEqual(
    sessionStore.get('android')?.actions.map(({ command }) => command),
    ['perf', 'perf'],
  );
});

test.each([
  { evidence: 'runtime descriptor', descriptor: { version: 1, body: { captureId: 'owned' } } },
  { evidence: 'no descriptor', descriptor: undefined },
])('retains failed native handoff with $evidence', async ({ descriptor }) => {
  const sessionStore = makeStore();
  const ledger = createPerfCaptureAdmissionLedger();
  const runtime = createPerfRuntime({
    perfNativeCaptureStart: async () => {
      throw new AppError('COMMAND_FAILED', 'marker unavailable', {
        reason: 'cleanup-unconfirmed',
        descriptor,
      });
    },
  });
  const response = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    sessionName: 'android',
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    perfCaptureAdmissionLedger: ledger,
    throwIfCanceled: () => {},
    req: {
      token: 't',
      session: 'android',
      command: 'perf',
      positionals: ['trace', 'start', 'xctrace'],
    },
  });
  assert.equal(response?.ok, false);
  if (response && !response.ok) assert.equal(response.error.message, 'marker unavailable');
  const store = perfCaptureDurableResource.store;
  const record = store.read(store.resolvePath(sessionStore.resolveSessionDir('android')));
  if (!descriptor) {
    assert.equal(record.status, 'missing');
    assert.throws(
      () => ledger.assertStartAllowed(sessionStore.get('android')!.device),
      (error) => error instanceof AppError && error.details?.reason === 'cleanup-unconfirmed',
    );
    return;
  }
  assert.equal(record.status, 'decoded');
  if (record.status === 'decoded') {
    assert.deepEqual(record.envelope.descriptor, descriptor);
    assert.equal(record.envelope.metadata?.phase, 'cleanup-pending');
    assert.equal(record.envelope.lifecycle, 'open');
  }
});

test.each(['shutdown', 'retire'] as const)(
  'perf refuses native startup after %s during binding',
  async (change) => {
    const sessionStore = makeStore();
    const ref = sessionStore.lookup('android')!;
    const start = vi.fn<PerfRuntimeOperations['perfNativeCaptureStart']>();
    const runtime = createPerfRuntime({ perfNativeCaptureStart: start });
    const bindDevice: BindDeviceRuntime = async (device, use) => {
      const bound = await runtime.bindDevice(device, use);
      if (change === 'shutdown') sessionStore.closeAdmission();
      else sessionStore.retire(ref);
      return bound;
    };
    const response = await handleSessionObservabilityCommands({
      host: createTestHostEnvironment(),
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: 'android',
        command: 'perf',
        positionals: ['trace', 'start', 'xctrace'],
      },
      sessionName: 'android',
      sessionStore,
      inspectFacts: runtime.inspectFacts,
      bindDevice,
      perfCaptureAdmissionLedger: createPerfCaptureAdmissionLedger(),
    });
    assert.equal(response?.ok, false);
    if (response && !response.ok)
      assert.equal(
        response.error.details?.reason,
        change === 'shutdown' ? 'daemon_shutting_down' : 'session_lifetime_ended',
      );
    assert.equal(start.mock.calls.length, 0);
  },
);

function makeStore() {
  const sessionStore = makeSessionStore('agent-device-perf-runtime-');
  sessionStore.publish(
    'android',
    makeAndroidSession('android', { appBundleId: 'com.example.app' }),
  );
  return sessionStore;
}

function createPerfRuntime(
  operations: Partial<PerfRuntimeOperations>,
  fact: RuntimeOperationFact = available,
  owner?: RuntimeOwnerRef,
) {
  const uses: string[][] = [];
  const factsFor = (device: DeviceInfo) => ({
    device: {
      family: device.platform,
      kind: device.kind,
      providerMode: 'local' as const,
    },
    operations: {
      appLogInspect: unavailable,
      appLogDoctor: unavailable,
      appLogStart: unavailable,
      appLogReattach: unavailable,
      appLogCleanup: unavailable,
      appState: unavailable,
      networkDump: unavailable,
      screenRecordingStart: unavailable,
      screenRecordingReattach: unavailable,
      screenRecordingCleanup: unavailable,
      ensureReady: unavailable,
      bootTarget: unavailable,
      bootTargetHeadless: unavailable,
      listApps: unavailable,
      ...unavailableDeploymentSnapshotAndShutdownOperationFacts,
      ...applicationLifecycleOperationFacts({
        resolveOpenTarget: unavailable,
        prepareApplicationOpen: unavailable,
        openApplication: unavailable,
        applyRuntimeHints: unavailable,
        clearRuntimeHints: unavailable,
        closeApplication: unavailable,
        finalizeApplicationClose: unavailable,
        prepareAppleRunner: unavailable,
        configureProviderPortReverse: unavailable,
      }),
      ...perfRuntimeOperationFacts({
        frames: fact,
        memorySample: fact,
        memorySnapshot: fact,
        nativeCapture: fact,
        profileReport: fact,
      }),
    },
  });
  const inspectFacts: InspectDeviceRuntimeFacts = async (device) => factsFor(device);
  const bindDevice: BindDeviceRuntime = async (device, use) => {
    uses.push([...use.required]);
    return narrowDeviceBinding(
      {
        device,
        owner: owner ?? localRuntimeOwner(device.platform),
        facts: factsFor(device),
        operations,
        [Symbol.asyncDispose]: async () => {},
      } satisfies import('@agent-device/contracts/platform-runtime').DeviceBinding<PlatformRuntimeOperations>,
      use,
    );
  };
  return { inspectFacts, bindDevice, uses };
}

test('a perf result does not record into a successor occupying the same address', async () => {
  const sessionStore = makeStore();
  const ref = sessionStore.lookup('android')!;
  const perfFrames = vi.fn(async () => {
    sessionStore.retire(ref);
    sessionStore.publish('android', makeAndroidSession('successor'));
    return { metric: { available: true, fps: 59.8 }, sampling: { method: 'fixture' } };
  });
  const runtime = createPerfRuntime({ perfFrames });
  const response = await handleSessionObservabilityCommands({
    host: createTestHostEnvironment(),
    platformServices: daemonPlatformServicesFixture(),
    req: { token: 't', session: 'android', command: 'perf', positionals: ['frames'] },
    sessionName: 'android',
    sessionStore,
    inspectFacts: runtime.inspectFacts,
    bindDevice: runtime.bindDevice,
    perfCaptureAdmissionLedger: createPerfCaptureAdmissionLedger(),
  });
  assert.equal(response?.ok, true, JSON.stringify(response));
  assert.deepEqual(sessionStore.get('android')!.actions, []);
});

const refusedReport = Object.freeze({
  available: false as const,
  reason: 'unsupported-provider-mode' as const,
});
test.each([
  { outcome: 'reports through it', ownsDevice: true, admission: available, exact: available },
  {
    outcome: 'reports through it when the kind is inferred',
    ownsDevice: true,
    admission: available,
    exact: available,
    inferKind: true,
  },
  {
    outcome: 'refuses after it lost the device',
    ownsDevice: false,
    admission: available,
    exact: available,
  },
  // Admission and execution must read the same owner: the device's ordinary owner never decides.
  {
    outcome: 'refuses when its own facts refuse the report',
    ownsDevice: true,
    admission: available,
    exact: refusedReport,
  },
  {
    outcome: 'reports when only the ordinary owner refuses',
    ownsDevice: true,
    admission: refusedReport,
    exact: available,
  },
])(
  'a provider-recorded Simpleperf profile binds report to its recording owner and $outcome',
  async ({ ownsDevice, admission, exact, inferKind }) => {
    const sessionStore = makeStore();
    const device = sessionStore.get('android')!.device;
    const owner = providerRuntimeOwner('adc', 'lease');
    const profile = {
      kind: 'simpleperf',
      mode: 'cpu-profile',
      type: 'cpu-profile',
      state: 'stopped',
      outPath: '/tmp/cpu.perf.data',
      packageName: 'com.example.app',
      appPid: '123',
      profilerPid: '4242',
      remotePath: '/data/local/tmp/cpu.perf.data',
    } as const;
    const handle: PerfNativeCaptureLiveHandle = {
      inspect: () => ({ ...profile, state: 'running' }),
      setOutputPath: vi.fn(),
      finish: async () => ({ status: 'completed', result: profile }),
      forceCleanup: async () => ({ status: 'cleaned' }),
      [Symbol.asyncDispose]: async () => {},
    };
    let fence: Parameters<PerfRuntimeOperations['perfNativeCaptureStart']>[0]['fence'] | undefined;
    const runtime = createPerfRuntime(
      {
        perfNativeCaptureStart: async (input) => {
          fence = input.fence;
          return {
            pendingHandle: new PendingTransferGuard(handle),
            envelope: createDurableResourceEnvelope({
              resourceKind: 'perf-capture',
              sessionId: input.sessionId,
              device: deviceIdentity(device),
              owner,
              fence: input.fence,
              lifecycle: 'open',
              descriptor: { version: 1, body: { kind: 'fixture' } },
            }),
            response: { ...profile, state: 'running' },
          };
        },
      },
      available,
      owner,
    );
    const perfProfileReport = vi.fn(async () => ({ entryCount: 3 }));
    const exactBinds: unknown[][] = [];
    let inspections = 0;
    const bindExactDevice: BindExactDeviceRuntime = async (target, exactOwner, exactFence, use) => {
      exactBinds.push([target.id, exactOwner, exactFence, [...use.required]]);
      if (!ownsDevice)
        throw new AppError('DEVICE_NOT_FOUND', 'No active ADC lease owns this device.');
      return narrowDeviceBinding(
        {
          device: target,
          owner: exactOwner,
          facts: withReportFact(await runtime.inspectFacts(target), exact),
          operations: { perfProfileReport },
          [Symbol.asyncDispose]: async () => {},
        } satisfies import('@agent-device/contracts/platform-runtime').DeviceBinding<PlatformRuntimeOperations>,
        use,
      );
    };
    const perf = async (positionals: string[]) =>
      await handleSessionObservabilityCommands({
        host: createTestHostEnvironment(),
        platformServices: daemonPlatformServicesFixture(),
        req: { token: 't', session: 'android', command: 'perf', positionals },
        sessionName: 'android',
        sessionStore,
        inspectFacts: async (target, requested) => {
          inspections += 1;
          return withReportFact(await runtime.inspectFacts(target, requested), admission);
        },
        bindDevice: runtime.bindDevice,
        bindExactDevice,
        requestScope: {
          signal: new AbortController().signal,
          diagnostics: { emit: vi.fn() },
          progress: { report: vi.fn() },
        },
        perfCaptureAdmissionLedger: createPerfCaptureAdmissionLedger(),
        throwIfCanceled: () => {},
      });

    const started = await perf(['cpu', 'profile', 'start', 'simpleperf']);
    assert.equal(started?.ok, true, JSON.stringify(started));
    const stopped = await perf(['cpu', 'profile', 'stop', 'simpleperf']);
    assert.equal(stopped?.ok, true, JSON.stringify(stopped));
    const inspectionsBeforeReport = inspections;
    const report = await perf(['cpu', 'profile', 'report', ...(inferKind ? [] : ['simpleperf'])]);

    // The ordinary route would pick whichever owner claims the device now, such as host adb.
    assert.deepEqual(runtime.uses, [['perfNativeCaptureStart']]);
    assert.deepEqual(exactBinds, [[device.id, owner, fence, ['perfProfileReport']]]);
    assert.equal(inspections, inspectionsBeforeReport);
    if (ownsDevice && exact.available) {
      assert.equal(report?.ok, true, JSON.stringify(report));
      assert.equal(perfProfileReport.mock.calls.length, 1);
    } else {
      assert.equal(report?.ok, false);
      if (report && !report.ok) {
        assert.equal(report.error.code, ownsDevice ? 'UNSUPPORTED_OPERATION' : 'DEVICE_NOT_FOUND');
      }
      assert.equal(perfProfileReport.mock.calls.length, 0);
    }
  },
);

function withReportFact<Facts extends { operations: object }>(
  facts: Facts,
  perfProfileReport: RuntimeOperationFact,
): Facts {
  return { ...facts, operations: { ...facts.operations, perfProfileReport } };
}
