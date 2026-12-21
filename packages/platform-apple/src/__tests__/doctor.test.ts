import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';

const {
  mockHasCachedRunnerArtifact,
  mockPrewarmRunnerCache,
  mockHostPlatform,
  mockReadIosDeviceDetails,
  mockReadIosDeviceLockState,
  mockProbeIosCopyTransport,
} = vi.hoisted(() => ({
  mockHasCachedRunnerArtifact: vi.fn(),
  mockPrewarmRunnerCache: vi.fn(),
  mockHostPlatform: vi.fn(),
  mockReadIosDeviceDetails: vi.fn(),
  mockReadIosDeviceLockState: vi.fn(),
  mockProbeIosCopyTransport: vi.fn(),
}));

vi.mock('../core/runner-client.ts', () => ({
  hasCachedAppleRunnerArtifact: mockHasCachedRunnerArtifact,
  prewarmAppleRunnerCache: mockPrewarmRunnerCache,
}));
vi.mock('../core/physical-device-coredevice.ts', () => ({
  readIosDeviceDetails: mockReadIosDeviceDetails,
  readIosDeviceLockState: mockReadIosDeviceLockState,
  probeIosCopyTransport: mockProbeIosCopyTransport,
}));
vi.mock('@agent-device/host-kit/process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/host-kit/process')>()),
  hostPlatform: mockHostPlatform,
}));

import type { HostDiagnosticsContext } from '@agent-device/contracts/host-diagnostics';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { IOS_DEVICE, IOS_SIMULATOR, MACOS_DEVICE } from './device-fixtures.ts';
import { applePhysicalDeviceReadinessCheck, appleRunnerWarmupCheck } from '../doctor.ts';

const ANDROID_EMULATOR: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

function contextWith(isProviderDevice = false): HostDiagnosticsContext {
  return Object.freeze({
    stateDir: '/tmp/state',
    metroPort: 8081,
    shouldProbeMetro: false,
    isProviderDevice: () => isProviderDevice,
    emitProgress: vi.fn(),
    listLocalDeviceInventory: async () => [],
    shouldPropagateInventoryProbeError: () => false,
    transportOverrides: Object.freeze({}),
  });
}

beforeEach(() => {
  mockHasCachedRunnerArtifact.mockReset();
  mockPrewarmRunnerCache.mockReset();
  mockPrewarmRunnerCache.mockResolvedValue(undefined);
  mockHostPlatform.mockReset();
  mockHostPlatform.mockReturnValue('darwin');
  mockReadIosDeviceDetails.mockReset();
  mockReadIosDeviceLockState.mockReset();
  mockProbeIosCopyTransport.mockReset();
});

test('does not warm non-iOS, physical, or provider-backed devices', async () => {
  const context = contextWith();

  assert.equal(await appleRunnerWarmupCheck(ANDROID_EMULATOR, context), undefined);
  assert.equal(await appleRunnerWarmupCheck(MACOS_DEVICE, context), undefined);
  assert.equal(await appleRunnerWarmupCheck(IOS_DEVICE, contextWith(true)), undefined);
  assert.equal(mockHostPlatform.mock.calls.length, 0);
  assert.equal(mockHasCachedRunnerArtifact.mock.calls.length, 0);
  assert.equal(mockPrewarmRunnerCache.mock.calls.length, 0);
});

test('does not warm an iOS simulator on a non-macOS host', async () => {
  mockHostPlatform.mockReturnValue('linux');

  assert.equal(await appleRunnerWarmupCheck(IOS_SIMULATOR, contextWith()), undefined);
  assert.equal(mockHasCachedRunnerArtifact.mock.calls.length, 0);
  assert.equal(mockPrewarmRunnerCache.mock.calls.length, 0);
});

test('reports a cached runner artifact without starting a build', async () => {
  mockHasCachedRunnerArtifact.mockResolvedValue(true);
  const context = contextWith();

  const check = await appleRunnerWarmupCheck(IOS_SIMULATOR, context);

  assert.deepEqual(check, {
    id: 'ios-runner-cache',
    status: 'pass',
    summary: 'iOS runner artifact cached; first open skips the runner build',
  });
  assert.equal(mockPrewarmRunnerCache.mock.calls.length, 0);
});

test('starts a missing runner build opportunistically and reports the wait command', async () => {
  let remaining = 100;
  mockHasCachedRunnerArtifact.mockImplementationOnce(async () => {
    remaining -= 40;
    return false;
  });
  const signal = new AbortController().signal;
  const context = { ...contextWith(), signal, remainingMs: () => remaining };

  const check = await appleRunnerWarmupCheck(IOS_SIMULATOR, context);

  assert.equal(check?.id, 'ios-runner-cache');
  assert.equal(check?.status, 'pass');
  assert.match(check?.summary ?? '', /started in the background/);
  assert.equal(
    check?.hint,
    'Run `agent-device prepare ios-runner` to wait for a fully warmed runner instead.',
  );
  assert.deepEqual(mockPrewarmRunnerCache.mock.calls, [
    [IOS_SIMULATOR, { signal, buildTimeoutMs: 60 }],
  ]);
});

test('a spent budget skips warmup before the abort timer runs', async () => {
  mockHasCachedRunnerArtifact.mockResolvedValue(false);
  const context = { ...contextWith(), remainingMs: () => 0 };
  assert.equal(await appleRunnerWarmupCheck(IOS_SIMULATOR, context), undefined);
  assert.equal(mockPrewarmRunnerCache.mock.calls.length, 0);
});

test.each(['before', 'during'])('expiry %s the cache read stops warmup', async (when) => {
  const controller = new AbortController();
  if (when === 'before') controller.abort();
  mockHasCachedRunnerArtifact.mockImplementationOnce(async () => {
    controller.abort();
    return false;
  });
  await assert.rejects(
    appleRunnerWarmupCheck(IOS_SIMULATOR, { ...contextWith(), signal: controller.signal }),
    (error) => error === controller.signal.reason,
  );
  assert.equal(mockHasCachedRunnerArtifact.mock.calls.length, when === 'before' ? 0 : 1);
  assert.equal(mockPrewarmRunnerCache.mock.calls.length, 0);
});

test('physical device readiness skips ineligible devices and hosts', async () => {
  const xctestDevice: DeviceInfo = { ...IOS_DEVICE, iosPhysicalDeviceBackend: 'xctest' };
  for (const device of [ANDROID_EMULATOR, IOS_SIMULATOR, MACOS_DEVICE, xctestDevice]) {
    assert.equal(await applePhysicalDeviceReadinessCheck(device, contextWith()), undefined);
  }
  assert.equal(await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith(true)), undefined);
  mockHostPlatform.mockReturnValue('linux');
  assert.equal(await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith()), undefined);
  assert.equal(mockReadIosDeviceDetails.mock.calls.length, 0);
  assert.equal(mockReadIosDeviceLockState.mock.calls.length, 0);
});

test('physical device readiness reports pass when unlocked and warn when locked', async () => {
  mockReadIosDeviceDetails.mockResolvedValue({ transportType: 'wired', tunnelState: 'connected' });
  mockReadIosDeviceLockState.mockResolvedValue({
    passcodeRequired: false,
    unlockedSinceBoot: true,
  });
  const ok = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());
  assert.ok(ok);
  assert.equal(ok.id, 'ios-physical-device');
  assert.equal(ok.status, 'pass');
  assert.match(ok.summary, /transport=wired, tunnel=connected, lock=unlocked/);
  assert.equal(ok.hint, undefined);
  assert.deepEqual(ok.evidence, {
    transportType: 'wired',
    tunnelState: 'connected',
    passcodeRequired: false,
    unlockedSinceBoot: true,
  });
  assert.equal(mockProbeIosCopyTransport.mock.calls.length, 0);

  mockReadIosDeviceLockState.mockResolvedValue({
    passcodeRequired: true,
    unlockedSinceBoot: false,
  });
  const locked = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());
  assert.ok(locked);
  assert.equal(locked.status, 'warn');
  assert.match(locked.summary, /lock=locked \(not unlocked since boot\)/);
  assert.match(locked.hint ?? '', /Unlock iPhone.*once after boot/);
  assert.equal(locked.evidence?.passcodeRequired, true);
});

test('physical device readiness reports info when lock state or details are unreadable', async () => {
  mockReadIosDeviceDetails.mockResolvedValue({ transportType: 'wired', tunnelState: 'connected' });
  mockReadIosDeviceLockState.mockResolvedValue(null);
  const lockUnreadable = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());
  assert.ok(lockUnreadable);
  assert.equal(lockUnreadable.status, 'info');
  assert.match(lockUnreadable.summary, /lock=unreadable/);
  assert.match(lockUnreadable.hint ?? '', /devicectl device info lockState/);

  mockReadIosDeviceDetails.mockResolvedValue(null);
  mockReadIosDeviceLockState.mockResolvedValue(null);
  const unreadable = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());
  assert.ok(unreadable);
  assert.equal(unreadable.status, 'info');
  assert.match(unreadable.summary, /lock=unreadable/);
  assert.match(unreadable.hint ?? '', /devicectl device info lockState/);
});

test.each([
  {
    name: 'pass',
    lockState: { passcodeRequired: false, unlockedSinceBoot: true },
    probe: { status: 'pass', durationMs: 42, fileCount: 3 },
    status: 'pass',
    hint: undefined,
    notHint: undefined,
  },
  {
    name: 'unlocked CoreDevice timeout',
    lockState: { passcodeRequired: false, unlockedSinceBoot: true },
    probe: {
      status: 'timeout',
      durationMs: 5000,
      reason: 'coredevice-timeout',
      detail: 'timed out',
    },
    status: 'warn',
    hint: /timed out while unlocked.*CoreDeviceService/,
    notHint: undefined,
  },
  {
    name: 'unreadable lock state CoreDevice timeout',
    lockState: null,
    probe: {
      status: 'timeout',
      durationMs: 5000,
      reason: 'coredevice-timeout',
      detail: 'timed out',
    },
    status: 'warn',
    hint: /CoreDeviceService/,
    notHint: /while unlocked/,
  },
  {
    name: 'failed probe',
    lockState: { passcodeRequired: false, unlockedSinceBoot: true },
    probe: {
      status: 'failed',
      durationMs: 120,
      reason: 'probe-failed',
      detail: 'ERROR: refused',
    },
    status: 'warn',
    hint: /Verify trust and connection.*systemCrashLogs/,
    notHint: undefined,
  },
  {
    name: 'locked device stall',
    lockState: { passcodeRequired: true, unlockedSinceBoot: true },
    probe: { status: 'timeout', durationMs: 5000, reason: 'device-locked', detail: 'timed out' },
    status: 'warn',
    hint: /Unlock iPhone/,
    notHint: undefined,
  },
])(
  'physical device readiness surfaces --probe-copy $name',
  async ({ lockState, probe, status, hint, notHint }) => {
    mockReadIosDeviceDetails.mockResolvedValue({
      transportType: 'wired',
      tunnelState: 'connected',
    });
    mockReadIosDeviceLockState.mockResolvedValue(lockState);
    mockProbeIosCopyTransport.mockResolvedValue(probe);
    const check = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, {
      ...contextWith(),
      probeCopy: true,
    });
    assert.equal(check?.status, status);
    assert.deepEqual(check?.evidence?.copyTransport, probe);
    if (hint) assert.match(check?.hint ?? '', hint);
    else assert.equal(check?.hint, undefined);
    if (notHint) assert.doesNotMatch(check?.hint ?? '', notHint);
  },
);
