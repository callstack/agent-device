import type { DeviceLease } from '@agent-device/contracts/device';
import { vi } from 'vitest';
import type { createRegistration } from '../runtime.ts';

type AndroidHost = Parameters<typeof createRegistration>[2];

function androidHostDefaults() {
  return {
    createLeaseInteractor: vi.fn(),
    createAdbRoute: vi.fn(() => ({ androidAdbRoute: true as const })),
    closeAdbRoute: vi.fn(async () => {}),
    getForegroundApp: vi.fn(),
    bindRuntimeHints: vi.fn().mockReturnValue({}),
    bindDeployment: vi.fn(),
    bindPerformance: vi.fn(),
    bindAppLogs: vi.fn(),
  } satisfies AndroidHost;
}

export function fakeAndroidHost(overrides: Partial<ReturnType<typeof androidHostDefaults>> = {}) {
  return { ...androidHostDefaults(), ...overrides };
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
