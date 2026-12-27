import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';

const {
  mockHasCachedRunnerArtifact,
  mockPrewarmRunnerCache,
  mockHostPlatform,
  mockReadIosDeviceReadiness,
} = vi.hoisted(() => ({
  mockHasCachedRunnerArtifact: vi.fn(),
  mockPrewarmRunnerCache: vi.fn(),
  mockHostPlatform: vi.fn(),
  mockReadIosDeviceReadiness: vi.fn(),
}));

vi.mock('../core/runner-client.ts', () => ({
  hasCachedAppleRunnerArtifact: mockHasCachedRunnerArtifact,
  prewarmAppleRunnerCache: mockPrewarmRunnerCache,
}));
vi.mock('../core/physical-device-coredevice.ts', () => ({
  readIosDeviceReadiness: mockReadIosDeviceReadiness,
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
  mockReadIosDeviceReadiness.mockReset();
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

const REMEDIES = {
  developerModeOff: 'Enable Developer Mode.',
  developerDiskImageUnavailable: 'Wait for Xcode device support.',
};

const ready = (overrides: Record<string, unknown> = {}) => ({
  available: true,
  developerMode: 'enabled',
  developerDiskImage: 'available',
  transportType: 'wired',
  tunnelState: 'connected',
  passcodeRequired: false,
  unlockedSinceBoot: true,
  remedies: REMEDIES,
  ...overrides,
});

test('physical device readiness skips ineligible devices and hosts', async () => {
  const xctestDevice: DeviceInfo = { ...IOS_DEVICE, iosPhysicalDeviceBackend: 'xctest' };
  for (const device of [ANDROID_EMULATOR, IOS_SIMULATOR, MACOS_DEVICE, xctestDevice]) {
    assert.equal(await applePhysicalDeviceReadinessCheck(device, contextWith()), undefined);
  }
  assert.equal(await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith(true)), undefined);
  mockHostPlatform.mockReturnValue('linux');
  assert.equal(await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith()), undefined);
  assert.equal(mockReadIosDeviceReadiness.mock.calls.length, 0);
});

test('physical device readiness reports pass, locked/degraded warn, and unreadable info', async () => {
  mockReadIosDeviceReadiness.mockResolvedValue(ready());
  const ok = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());
  assert.equal(ok?.id, 'ios-physical-device');
  assert.equal(ok?.status, 'pass');
  assert.equal(ok?.hint, undefined);
  assert.match(ok?.summary ?? '', /transport=wired, tunnel=connected, lock=unlocked/);
  assert.deepEqual(ok?.evidence, {
    transportType: 'wired',
    tunnelState: 'connected',
    passcodeRequired: false,
    unlockedSinceBoot: true,
    developerMode: 'enabled',
    developerDiskImage: 'available',
  });

  mockReadIosDeviceReadiness.mockResolvedValue(
    ready({
      developerMode: 'disabled',
      developerDiskImage: 'unavailable',
      passcodeRequired: true,
      unlockedSinceBoot: false,
    }),
  );
  const locked = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());
  assert.equal(locked?.status, 'warn');
  assert.match(
    locked?.summary ?? '',
    /lock=locked \(not unlocked since boot\).*developerMode=disabled/,
  );
  assert.match(locked?.hint ?? '', /Unlock iPhone.*once after boot.*Enable Developer Mode/);

  mockReadIosDeviceReadiness.mockResolvedValue({
    available: false,
    reason: 'device_readiness_unreadable',
    hint: 'Read details directly.',
  });
  const unreadable = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());
  assert.equal(unreadable?.status, 'info');
  assert.equal(unreadable?.hint, 'Read details directly.');

  mockReadIosDeviceReadiness.mockResolvedValue(
    ready({ passcodeRequired: undefined, unlockedSinceBoot: undefined }),
  );
  const lockUnreadable = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());
  assert.equal(lockUnreadable?.status, 'info');
  assert.match(lockUnreadable?.hint ?? '', /devicectl device info lockState/);
});

test('an unreachable physical device warns with the step that reaches it', async () => {
  mockReadIosDeviceReadiness.mockResolvedValue({
    available: false,
    reason: 'device_readiness_unreadable',
    hint: 'Read details directly.',
    transportType: 'localNetwork',
    tunnelState: 'unavailable',
  });
  const check = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());

  assert.equal(check?.status, 'warn');
  assert.match(check?.summary ?? '', /iPhone is unreachable: .*tunnel=unavailable/);
  assert.match(check?.hint ?? '', /^CoreDevice cannot reach the device\. Connect it/);

  // Stale paired facts do not displace the step that has to come first.
  mockReadIosDeviceReadiness.mockResolvedValue(
    ready({ tunnelState: 'unavailable', developerMode: 'disabled', passcodeRequired: undefined }),
  );
  const stale = await applePhysicalDeviceReadinessCheck(IOS_DEVICE, contextWith());
  assert.equal(stale?.status, 'warn');
  assert.equal(stale?.hint, check?.hint);
});
