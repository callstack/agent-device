import type { DeviceLease } from '@agent-device/contracts/device';
import { type Mock, vi } from 'vitest';
import type { prepareAdb } from '../tunnel.ts';
import type { createRegistration } from '../runtime.ts';

type AndroidHost = Parameters<typeof createRegistration>[2];
type FakeAndroidHost = { [K in keyof AndroidHost]: Mock<AndroidHost[K]> };

export function fakeAndroidHost(overrides: Partial<FakeAndroidHost> = {}): FakeAndroidHost {
  return {
    createLeaseInteractor: vi.fn(),
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue({}),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn(),
    bindAppLogs: vi.fn(),
    ...overrides,
  };
}

export const lease: DeviceLease = {
  leaseId: 'session-one',
  tenantId: 'tenant',
  runId: 'run',
  backend: 'android-instance',
  leaseProvider: 'adc',
  createdAt: 1,
  expiresAt: 1000,
  heartbeatAt: 1,
};
export const url = 'wss://adc.test/v2/leases/a0000000-0000-4000-8000-000000000001/adb';

export function fakeTunnel(
  overrides: Partial<ReturnType<typeof prepareAdb>> = {},
): ReturnType<typeof prepareAdb> {
  return {
    serial: 'localfilesystem:/test-device',
    socketSpec: 'localfilesystem:/test-server',
    connect: async () => {},
    link: { kind: 'ready' },
    reverses: new Map(),
    requireOnline: () => {},
    closed: new AbortController().signal,
    close: async () => {},
    ...overrides,
  };
}
