import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
/**
 * Custom actions are read through the private-AX snapshot backend, which the
 * runner has on iOS simulators and on physical iPhones and iPads. Every other
 * target would accept `--actions`, take an ordinary capture, and return nodes with no `actions` —
 * indistinguishable from "this screen has no custom actions". The guard runs after the session device
 * is resolved but before any device work, so a seeded session exercises it
 * without a real device.
 */
import { test, expect } from 'vitest';
import path from 'node:path';

import type { DeviceInfo } from '@agent-device/kernel/device';
import { createRequestHandler } from '../../__tests__/support/test-device-runtime-gateway.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import type { SessionState } from '../../core/session-state.ts';
import type { DeviceRuntimeGateway } from '@agent-device/contracts/platform-runtime';
import {
  type PlatformRuntimeOperations,
  captureSnapshotUse,
} from '@agent-device/contracts/platform-runtime-operations';
import { snapshotRuntimeFixture } from '../../__tests__/support/snapshot-runtime-fixture.ts';
import { mkdtempForTestSync, createTestHostEnvironment } from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';

function snapshotDeviceRuntimeGateway(): DeviceRuntimeGateway<PlatformRuntimeOperations> {
  const runtime = snapshotRuntimeFixture();
  return {
    inspectFacts: runtime.inspectFacts,
    bind: async ({ device }) => {
      const [facts, binding] = await Promise.all([
        runtime.inspectFacts(device),
        runtime.bindDevice(device, captureSnapshotUse),
      ]);
      return {
        ...binding,
        facts,
        [Symbol.asyncDispose]: async () => {},
      };
    },
    shutdown: async () => {},
  };
}

function handlerForDevice(device: DeviceInfo) {
  const sessionStore = makeSessionStore('agent-device-custom-actions-guard-');
  sessionStore.publish('default', {
    name: 'default',
    device,
    appBundleId: 'com.example.app',
  } as SessionState);
  return createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGateways(),
    deviceRuntimeGateway: snapshotDeviceRuntimeGateway(),
    trackDownloadableArtifact: () => 'artifact-id',
  });
}

async function snapshotWithActions(device: DeviceInfo) {
  return await handlerForDevice(device)({
    token: 'test-token',
    session: 'default',
    command: 'snapshot',
    positionals: [],
    flags: { snapshotCustomActions: true, snapshotInteractiveOnly: true },
  });
}

const unsupportedTargets: DeviceInfo[] = [
  { platform: 'android', id: 'emulator-5554', name: 'Pixel', kind: 'emulator' },
  { platform: 'android', id: 'ABC123', name: 'Pixel 9', kind: 'device' },
  { platform: 'apple', id: 'mac', name: 'Mac', kind: 'device', appleOs: 'macos' },
  // A physical Apple TV is the subtle one: it is iOS-family, but its runner has no private AX.
  { platform: 'apple', id: 'udid', name: 'Apple TV', kind: 'device', appleOs: 'tvos' },
  { platform: 'linux', id: 'local', name: 'Linux', kind: 'device' },
  { platform: 'web', id: 'chrome', name: 'Chrome', kind: 'device' },
];

for (const device of unsupportedTargets) {
  test(`--actions is refused on ${device.platform}/${device.kind}/${device.appleOs ?? '-'}`, async () => {
    const response = await snapshotWithActions(device);

    expect(response.ok).toBe(false);
    if (response.ok) return;
    expect(response.error.code).toBe('UNSUPPORTED_OPERATION');
    expect(response.error.message).toMatch(/--actions requires an iOS simulator/);
    // The message has to name the target, or the caller cannot tell which half
    // of the request was impossible.
    expect(response.error.message).toContain(device.platform);
  });
}

const supportedTargets: DeviceInfo[] = [
  { platform: 'apple', id: 'sim-udid', name: 'iPhone 17 Pro', kind: 'simulator', appleOs: 'ios' },
  { platform: 'apple', id: 'iphone-udid', name: 'iPhone', kind: 'device', appleOs: 'ios' },
  { platform: 'apple', id: 'ipad-udid', name: 'iPad', kind: 'device', appleOs: 'ipados' },
];

for (const device of supportedTargets) {
  test(`--actions is not refused on ${device.platform}/${device.kind}/${device.appleOs}`, async () => {
    const response = await snapshotWithActions(device);

    // It fails later (no real runner behind this seeded session), but never on
    // the platform guard.
    expect(response.ok).toBe(false);
    if (response.ok) return;
    expect(response.error.message).not.toMatch(/--actions requires/);
    expect(response.error.details?.reason).not.toBe('unsupported-platform-leaf');
  });
}
