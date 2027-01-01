import { expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  ANDROID_EMULATOR,
  IOS_DEVICE,
  IOS_SIMULATOR,
  createLiveTestHostEnvironment,
} from '@agent-device/test-kit';

const stopIosRunnerSession = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@agent-device/platform-apple/runner/operations', () => ({ stopIosRunnerSession }));

import { createPlatformResourceCleanup } from './platform-runtime-resource-cleanup.ts';

const platformResourceCleanup = createPlatformResourceCleanup(createLiveTestHostEnvironment());

const PLAIN_CLOSE = { shutdownRequested: false, hasScreenRecording: false, leaseWillEnd: false };

function retains(device: DeviceInfo, overrides: Partial<typeof PLAIN_CLOSE> = {}): boolean {
  return platformResourceCleanup.retainExecutionHostAfterClose({
    device,
    ...PLAIN_CLOSE,
    ...overrides,
  });
}

test('a plain close keeps the runner host of an iOS simulator', () => {
  expect(retains(IOS_SIMULATOR)).toBe(true);
  expect(retains({ ...IOS_SIMULATOR, simulatorSetPath: '/tmp/tenant-a/simulator-set' })).toBe(true);
});

test.each([
  { name: 'a shutdown request', overrides: { shutdownRequested: true } },
  { name: 'a live screen recording', overrides: { hasScreenRecording: true } },
  { name: 'a lease that ends on close', overrides: { leaseWillEnd: true } },
])('$name releases the runner host of an iOS simulator and a physical iPhone', ({ overrides }) => {
  expect(retains(IOS_SIMULATOR, overrides)).toBe(false);
  expect(retains(IOS_DEVICE, overrides)).toBe(false);
});

test('a plain close keeps the runner host of a CoreDevice iPhone and iPad', () => {
  expect(retains(IOS_DEVICE)).toBe(true);
  expect(retains({ ...IOS_DEVICE, appleOs: 'ipados' })).toBe(true);
});

test('other physical Apple devices and a non-Apple device keep no runner host', () => {
  expect(retains({ ...IOS_DEVICE, iosPhysicalDeviceBackend: 'xctest' })).toBe(false);
  expect(retains({ ...IOS_DEVICE, appleOs: 'tvos', target: 'tv' })).toBe(false);
  expect(retains({ ...IOS_DEVICE, appleOs: 'visionos' })).toBe(false);
  expect(retains(ANDROID_EMULATOR)).toBe(false);
});

test('a failed open stops the kept runner of a CoreDevice iPhone only', async () => {
  await platformResourceCleanup.stopKeptExecutionHost(IOS_SIMULATOR);
  await platformResourceCleanup.stopKeptExecutionHost({
    ...IOS_DEVICE,
    iosPhysicalDeviceBackend: 'xctest',
  });
  expect(stopIosRunnerSession).not.toHaveBeenCalled();

  await platformResourceCleanup.stopKeptExecutionHost(IOS_DEVICE);
  expect(stopIosRunnerSession.mock.calls).toEqual([[IOS_DEVICE.id]]);
});
