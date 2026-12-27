import { expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  IOS_DEVICE,
  LINUX_DEVICE,
  unavailableDeploymentSnapshotAndShutdownOperationFacts,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import { SessionCoordinator } from '../../../core/session-store.ts';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import { applicationLifecycleOperationFacts } from '@agent-device/contracts/application-lifecycle-runtime';
import {
  type RuntimeFacts,
  localRuntimeOwner,
  narrowDeviceBinding,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import { handleDoctorCommand } from '../session-doctor.ts';
import { appendDeviceInventoryCheck } from '../session-doctor-device.ts';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
} from '@agent-device/host-kit/request';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import { hostDiagnosticsFixture } from '../../../__tests__/support/host-diagnostics-fixture.ts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';

vi.mock('../session-doctor-device.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session-doctor-device.ts')>();
  return {
    ...actual,
    appendDeviceInventoryCheck: vi.fn(async () => undefined),
  };
});
vi.mock('../session-doctor-metro.ts', () => ({
  probeMetro: vi.fn(async () => ({ id: 'metro', status: 'pass', summary: 'mocked' })),
}));

function runtimeFactsFor(
  device: RuntimeFacts<PlatformRuntimeOperations>['device'],
): RuntimeFacts<PlatformRuntimeOperations> {
  const available = { available: true } as const;
  const unavailable = { available: false, reason: 'unsupported-platform-leaf' } as const;
  return {
    device,
    operations: {
      appLogInspect: unavailable,
      appLogDoctor: unavailable,
      appLogStart: unavailable,
      appLogReattach: unavailable,
      appLogCleanup: unavailable,
      appState: unavailable,
      listApps: available,
      networkDump: unavailable,
      screenRecordingStart: unavailable,
      screenRecordingReattach: unavailable,
      screenRecordingCleanup: unavailable,
      ensureReady: available,
      bootTarget: unavailable,
      bootTargetHeadless: unavailable,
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
    },
  };
}

test('doctor app checks retain runtime admission failures as a failed target-app check', async () => {
  const sessionName = 'doctor-app-runtime-failure';
  const sessionStore = makeSessionStore('agent-device-doctor-app-runtime-');
  const ref = sessionStore.publish(sessionName, {
    name: sessionName,
    device: LINUX_DEVICE,
    createdAt: Date.now(),
    actions: [],
  });
  const inspectFacts: InspectDeviceRuntimeFacts = vi.fn(async () => {
    throw new AppError('COMMAND_FAILED', 'runtime facts admission failed');
  });
  const bindDevice: BindDeviceRuntime = vi.fn(async () => {
    throw new AppError('COMMAND_FAILED', 'runtime binding should not be reached');
  });

  const req = {
    token: 't',
    session: sessionName,
    command: 'doctor',
    positionals: [],
    flags: { session: sessionName, targetApp: 'com.example.app' },
  };
  const response = await handleDoctorCommand({
    host: createTestHostEnvironment(),
    hostDiagnostics: hostDiagnosticsFixture(),
    platformServices: daemonPlatformServicesFixture(),
    req,
    doctorSession: new SessionCoordinator(sessionStore).authorize(req, ref, () => true),
    sessionName,
    sessionStore,
    inspectFacts,
    bindDevice,
  });

  expect(response?.ok).toBe(true);
  if (!response?.ok) return;
  const checks = (response.data as { checks: Array<Record<string, unknown>> }).checks;
  expect(checks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 'target-app',
        status: 'fail',
        summary: expect.stringContaining('runtime facts admission failed'),
      }),
    ]),
  );
  expect(inspectFacts).toHaveBeenCalledOnce();
});

test('doctor preserves the legacy unsupported HarmonyOS target-app check', async () => {
  const harmonyDevice = {
    platform: 'harmonyos' as const,
    id: 'harmony-doctor-device',
    name: 'HarmonyOS doctor device',
    kind: 'device' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const runtimeFacts = () =>
    runtimeFactsFor({
      family: 'harmonyos',
      kind: 'device',
      target: 'mobile',
      providerMode: 'local',
    });
  const inspectFacts: InspectDeviceRuntimeFacts = vi.fn(async () => runtimeFacts());
  const ensureReady = vi.fn(async () => ({ ...harmonyDevice, booted: true }));
  const listApps = vi.fn(async () => [{ id: 'com.example.application', name: 'application' }]);
  const bindCount = vi.fn();
  const bindDevice: BindDeviceRuntime = async (device, use) => {
    bindCount();
    return narrowDeviceBinding(
      {
        device,
        owner: localRuntimeOwner('harmonyos'),
        facts: runtimeFacts(),
        operations: { ensureReady, listApps },
        [Symbol.asyncDispose]: async () => {},
      },
      use,
    );
  };
  const sessionName = 'doctor-harmony-app-runtime';
  const sessionStore = makeSessionStore('agent-device-doctor-harmony-');
  const ref = sessionStore.publish(sessionName, {
    name: sessionName,
    device: harmonyDevice,
    createdAt: Date.now(),
    actions: [],
  });

  const req = {
    token: 't',
    session: sessionName,
    command: 'doctor',
    positionals: [],
    flags: { session: sessionName, targetApp: 'com.example.application' },
  };
  const response = await handleDoctorCommand({
    host: createTestHostEnvironment(),
    hostDiagnostics: hostDiagnosticsFixture(),
    platformServices: daemonPlatformServicesFixture(),
    req,
    doctorSession: new SessionCoordinator(sessionStore).authorize(req, ref, () => true),
    sessionName,
    sessionStore,
    inspectFacts,
    bindDevice,
  });

  expect(response?.ok).toBe(true);
  if (!response?.ok) return;
  const checks = (response.data as { checks: Array<Record<string, unknown>> }).checks;
  expect(checks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 'target-app',
        status: 'info',
        summary: 'Target app installation checks are not supported for harmonyos.',
      }),
    ]),
  );
  expect(inspectFacts).not.toHaveBeenCalled();
  expect(bindCount).not.toHaveBeenCalled();
  expect(ensureReady).not.toHaveBeenCalled();
  expect(listApps).not.toHaveBeenCalled();
});

test.each(['stalled', 'late', 'early'] as const)('doctor handles a %s app check', async (mode) => {
  const simulator = {
    platform: 'apple' as const,
    appleOs: 'ios' as const,
    id: 'doctor-app-deadline-sim',
    name: 'iPhone 17',
    kind: 'simulator' as const,
    target: 'mobile' as const,
    booted: true,
  };
  const facts = runtimeFactsFor({
    family: 'apple',
    kind: 'simulator',
    target: 'mobile',
    providerMode: 'local',
  });
  let bindScope: PlatformRequestScope | undefined;
  const cutoff = Date.now() + (mode === 'stalled' ? 100 : 10000);
  const ensureReady = vi.fn(async () => simulator);
  const budgets: Array<number | undefined> = [];
  const hostDiagnostics = hostDiagnosticsFixture({
    warmupCheck: async (_, context) => {
      budgets.push(context.remainingMs?.());
      return undefined;
    },
  });
  const clock = vi.spyOn(Date, 'now');
  const listApps = vi.fn(async () => {
    if (mode === 'early') {
      clock.mockReturnValue(cutoff - 500);
      return [{ id: 'com.example.app', name: 'Example' }];
    }
    if (mode === 'late') {
      clock.mockReturnValue(cutoff);
      throw new Error('late inventory failure');
    }
    return await new Promise<never>((_, reject) => {
      bindScope?.signal.addEventListener('abort', () => reject(bindScope?.signal.reason), {
        once: true,
      });
    });
  });
  const bindDevice: BindDeviceRuntime = async (device, use, _cache, scope) => {
    bindScope = scope;
    return narrowDeviceBinding(
      {
        device,
        owner: localRuntimeOwner('apple'),
        facts,
        operations: { ensureReady, listApps },
        [Symbol.asyncDispose]: async () => {},
      },
      use,
    );
  };
  const sessionName = 'doctor-app-deadline';
  const sessionStore = makeSessionStore('agent-device-doctor-app-deadline-');
  const ref = sessionStore.publish(sessionName, {
    name: sessionName,
    device: simulator,
    createdAt: Date.now(),
    actions: [],
  });
  const requestId = 'doctor-app-deadline-request';
  const registration = registerRequestAbort(requestId, undefined, {
    resultDeadlineMs: cutoff,
  });
  const req = {
    token: 't',
    session: sessionName,
    command: 'doctor',
    positionals: [],
    flags: { session: sessionName, platform: 'ios' as const, targetApp: 'com.example.app' },
    meta: { requestId },
  };
  try {
    const response = await handleDoctorCommand({
      // No PATH, so the agent-device PATH probe spends none of the budget.
      host: createTestHostEnvironment({ env: {} }),
      hostDiagnostics,
      platformServices: daemonPlatformServicesFixture(),
      req,
      doctorSession: new SessionCoordinator(sessionStore).authorize(req, ref, () => true),
      sessionName,
      sessionStore,
      inspectFacts: async () => facts,
      bindDevice,
    });

    expect(response?.ok).toBe(true);
    expect(listApps).toHaveBeenCalledOnce();
    expect(ensureReady).toHaveBeenCalledWith(expect.objectContaining({ skipRunnerWarmup: true }));
    const early = mode === 'early';
    expect(bindScope?.signal.aborted).toBe(!early);
    expect(budgets).toEqual(early ? [500] : []);
    if (response?.ok) {
      const { checks } = response.data as { checks: Array<{ id: string; status: string }> };
      const app = checks.find((check) => check.id === 'target-app');
      if (early) expect(app?.status).toBe('pass');
      else expect(app).toBeUndefined();
    }
  } finally {
    clock.mockRestore();
    clearRequestAbortRegistration(registration);
  }
});

test('doctor checks the phone the selectors name, not the session device they contradict', async () => {
  const sessionName = 'doctor-other-phone';
  const sessionStore = makeSessionStore('agent-device-doctor-other-phone-');
  const sessionPhone = { ...IOS_DEVICE, id: 'phone-in-session', booted: true };
  const namedPhone = { ...IOS_DEVICE, id: 'phone-named', booted: false };
  const ref = sessionStore.publish(sessionName, {
    name: sessionName,
    device: sessionPhone,
    createdAt: Date.now(),
    actions: [],
  });
  const checkedDevices = async (udid: string | undefined, devices: (typeof IOS_DEVICE)[]) => {
    vi.mocked(appendDeviceInventoryCheck).mockResolvedValueOnce({
      devices,
      hostDevices: devices,
      platform: 'ios',
    });
    const hostDiagnostics = hostDiagnosticsFixture();
    const req = {
      token: 't',
      session: sessionName,
      command: 'doctor',
      positionals: [],
      flags: { session: sessionName, ...(udid ? { udid } : {}) },
    };
    await handleDoctorCommand({
      host: createTestHostEnvironment(),
      hostDiagnostics,
      platformServices: daemonPlatformServicesFixture(),
      req,
      doctorSession: new SessionCoordinator(sessionStore).authorize(req, ref, () => true),
      sessionName,
      sessionStore,
    });
    return vi.mocked(hostDiagnostics.deviceChecks).mock.calls.map(([device]) => device.id);
  };

  expect(await checkedDevices(namedPhone.id, [namedPhone])).toEqual([namedPhone.id]);
  expect(await checkedDevices('phone-absent', [])).toEqual([]);
  expect(await checkedDevices(sessionPhone.id, [sessionPhone])).toEqual([sessionPhone.id]);
  expect(await checkedDevices(undefined, [sessionPhone, namedPhone])).toEqual([sessionPhone.id]);
});
