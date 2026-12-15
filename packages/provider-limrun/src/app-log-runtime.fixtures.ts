import { loadProviderAndroidInteractionFacts } from '@agent-device/capture-kit/provider-interaction';
import {
  unavailableFact,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import { setTimeout as sleep } from 'node:timers/promises';
import { testIosRunner } from './ios-runner.fixtures.ts';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { LimrunPlatformRuntimeOwnerOptions } from './app-log-runtime.ts';

const androidInteractionFacts = await loadProviderAndroidInteractionFacts();

export const limrunIosSimulator: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'limrun:ios:lease-a',
  name: 'Limrun iOS',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

export const limrunScope: PlatformRequestScope = {
  signal: new AbortController().signal,
  diagnostics: { emit: () => {} },
  progress: { report: () => {} },
};

/**
 * One inert owner wiring. Each scenario overrides only the ports it asserts on, so a new required
 * option lands in a single place instead of every construction site.
 */
export function limrunOwnerOptions(
  overrides: Partial<LimrunPlatformRuntimeOwnerOptions> = {},
): LimrunPlatformRuntimeOwnerOptions {
  return {
    androidInteractionFacts,
    androidClipboardReadRouteUnavailable: () =>
      unavailableFact(PLATFORM_RUNTIME_REASONS.androidClipboardReadRouteUnavailable.reason),
    bindPerformance: async () => undefined,
    host: unusedLimrunHost(),
    runtimeInstance: 'default',
    ownsDevice: () => true,
    hasLiveSession: () => true,
    getIosRunner: (device) => (device.platform === 'apple' ? testIosRunner : undefined),
    getInteractor: () => undefined,
    getDeviceSession: () => undefined,
    openCurrent: async () => undefined,
    reconnect: async () => ({ status: 'missing' }),
    listApps: async () => [],
    getAppState: async () => ({ package: 'com.example.app', activity: '.MainActivity' }),
    configurePortReverse: async () => undefined,
    ...overrides,
  };
}

export function unusedLimrunHost(): PlatformRuntimeHost {
  // Lifecycle scenarios use the clock; unrelated host ports remain inert.
  return {
    clock: {
      now: () => Date.now(),
      sleep: async (milliseconds: number, signal?: AbortSignal) => {
        await sleep(milliseconds, undefined, { signal });
      },
    },
    artifacts: {
      resolveSession: (sessionId: string) => ({
        outputPath: `/sessions/${sessionId}/app.log`,
        pidPath: `/sessions/${sessionId}/app-log.pid`,
      }),
    },
    commands: {
      which: async () => undefined,
      run: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    appLogs: {
      readRecent: async () => ({
        path: '/sessions/session/app.log',
        exists: false,
        text: '',
        skippedLines: 0,
      }),
      readProcessMarker: async () => ({ status: 'missing' }),
    },
    snapshot: {
      captureSurface: async () => ({
        backend: 'xctest' as const,
        producer: 'appium-source' as const,
        nodes: [],
      }),
      presentIosAcquisition: async () => ({
        backend: 'xctest' as const,
        producer: 'appium-source' as const,
        nodes: [],
      }),
    },
  } as unknown as PlatformRuntimeHost;
}
