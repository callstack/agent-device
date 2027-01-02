import { vi } from 'vitest';
import type { OpenApplicationInput } from '@agent-device/contracts/application-lifecycle-runtime';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { simulatorApproving } from './launch-confirmation.fixtures.ts';
import { bindAppleApplicationLifecycle } from './lifecycle.ts';
import { platformRuntimeHostFixture } from './runtime.fixtures.ts';
import type { LaunchObservation, LaunchObservationPort } from './snapshot-observability.ts';

/**
 * The app `resolveIosSimulatorDeepLinkBundleId` answers as the launch URL's scheme owner. Each test
 * file mocks that module onto this object, so the owner a case wants is one assignment.
 */
export const urlOwner: { resolve: () => Promise<string | undefined> } = {
  resolve: async () => 'com.example.app',
};

export function resetUrlOwner(): void {
  urlOwner.resolve = async () => 'com.example.app';
}

export const device: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'ios-device',
  name: 'iPhone',
  kind: 'device',
  target: 'mobile',
  booted: true,
  iosPhysicalDeviceBackend: 'coredevice',
};

export const simulator: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'ios-simulator',
  name: 'iPhone 17 Pro',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

/**
 * The tvOS Simulator leaf (#4653): its launches may be held behind a launch confirmation like the
 * handheld Simulators'. It has no host AX bridge, so a settle on it never observes.
 */
export const tvOsSimulator: DeviceInfo = {
  platform: 'apple',
  appleOs: 'tvos',
  id: 'tv-simulator',
  name: 'Apple TV 4K',
  kind: 'simulator',
  target: 'tv',
  booted: true,
};

export function openInput(): OpenApplicationInput {
  return {
    target: 'com.example.app',
    positionals: ['com.example.app'],
    appBundleId: 'com.example.app',
    surface: 'app',
    hasExistingSession: true,
    relaunch: true,
    prewarmRunnerBeforeOpen: false,
    enableTestIme: false,
    stateDir: '/tmp/agent-device-lifecycle-test',
    execution: {},
  };
}

export function simulatorHost(overrides: {
  prewarmRunnerSession?: () => Promise<void>;
  hasLiveRunnerSession?: () => Promise<boolean>;
  events: string[];
}) {
  const interactor = {
    close: vi.fn(async () => {
      overrides.events.push('close');
    }),
    open: vi.fn(async () => {
      overrides.events.push('open');
    }),
  } as unknown as Interactor;
  const baseHost = platformRuntimeHostFixture();
  const prewarmRunnerSession = vi.fn(
    overrides.prewarmRunnerSession ??
      (async () => {
        overrides.events.push('prewarm');
      }),
  );
  const notifyRunnerAppRelaunched = vi.fn(async () => {
    overrides.events.push('reset');
  });
  const hasLiveRunnerSession = vi.fn(overrides.hasLiveRunnerSession ?? (async () => false));
  const releaseSpeculativeRunner = vi.fn(async () => {
    overrides.events.push('release');
    return true;
  });
  const host = {
    ...baseHost,
    clock: { ...baseHost.clock, sleep: async () => {} },
    localInteractors: { resolve: async () => interactor },
    appleApplications: {
      ...baseHost.appleApplications,
      prewarmRunnerSession,
      notifyRunnerAppRelaunched,
      hasLiveRunnerSession,
      releaseSpeculativeRunner,
    },
  } as unknown as PlatformRuntimeHost;
  return {
    host,
    prewarmRunnerSession,
    notifyRunnerAppRelaunched,
    hasLiveRunnerSession,
    releaseSpeculativeRunner,
  };
}

export const LAUNCH_URL = 'example://automation';
export const UNOBSERVABLE: LaunchObservation = {
  observation: 'unobservable',
  proof: 'no-running-process',
};
export const COMING_UP: LaunchObservation = {
  observation: 'unobservable',
  proof: 'launch-transition',
};
export const OBSERVABLE: LaunchObservation = { observation: 'observable' };
export const SPAWN_TIMEOUT = new AppError('COMMAND_FAILED', 'xcrun timed out', {
  timeoutMs: 10_000,
});

export function launchUrlInput(): OpenApplicationInput {
  return {
    ...openInput(),
    runtimeLaunchUrl: LAUNCH_URL,
    execution: { plannedOperations: ['captureSnapshot'] },
  };
}

/**
 * A Simulator whose host AX bridge reports `observations` in turn after each settle, and whose
 * runner answers the alert read with `readAlert`.
 */
export function launchUrlSimulator(
  readAlert: () => Promise<Record<string, unknown>>,
  observations: readonly LaunchObservation[] = [{ observation: 'observable' }],
  legs: Readonly<{
    acceptAlert?: () => Promise<unknown>;
    resolveInteractor?: () => Promise<void>;
    owner?: () => Promise<string | undefined>;
    device?: DeviceInfo;
    /** Observes through this port instead of the scripted `observations`. */
    observation?: LaunchObservationPort;
  }> = {},
) {
  if (legs.owner) urlOwner.resolve = legs.owner;
  const events: string[] = [];
  const pending = [...observations];
  const interactor = {
    open: vi.fn(async (_app: string, options?: { url?: string }) => {
      events.push(options?.url ? `open ${options.url}` : 'open');
    }),
    readAlert: vi.fn(async () => {
      events.push('alert get');
      return await readAlert();
    }),
    awaitAlert: vi.fn(async () => {
      events.push('alert wait');
      return await readAlert();
    }),
    acceptAlert: vi.fn(async () => {
      events.push('alert accept');
      return await (legs.acceptAlert ?? (async () => ({})))();
    }),
  } as unknown as Interactor;
  let resolutions = 0;
  const { host, releaseSpeculativeRunner, prewarmRunnerSession } = simulatorHost({ events });
  const lifecycle = bindAppleApplicationLifecycle({
    host: {
      ...host,
      localInteractors: {
        resolve: async () => {
          resolutions += 1;
          // The open dispatch resolves first; later resolutions serve the confirmation answer.
          if (resolutions > 1) await legs.resolveInteractor?.();
          return interactor;
        },
      },
    },
    device: legs.device ?? simulatorApproving(simulator, { example: 'com.example.app' }),
    signal: new AbortController().signal,
    observation: legs.observation ?? {
      awaitObservable: async () => {
        const observed = (pending.length > 1 ? pending.shift() : pending[0]) ?? {
          observation: 'observable',
        };
        events.push(`observe ${observed.observation}`);
        return observed;
      },
    },
  });
  return {
    lifecycle,
    events,
    interactor,
    releaseSpeculativeRunner,
    prewarmRunnerSession,
    resolutions: () => resolutions,
  };
}

/** A Shutdown Simulator host whose boot and bootstatus calls run the given hooks before succeeding. */
export function coldSimulatorLifecycleHost(
  hooks: {
    onBoot?: () => void;
    onBootstatus?: () => void;
    bootstatusExitCode?: number;
    /** When set, `simctl boot` answers this instead of succeeding. */
    bootFailure?: { stdout?: string; stderr: string; exitCode: number };
  } = {},
) {
  const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
  let state = 'Shutdown';
  const run: PlatformRuntimeHost['appleTools']['run'] = vi.fn(async (request) => {
    calls.push({ args: [...request.args], timeoutMs: request.timeoutMs });
    if (request.args.includes('list')) {
      return {
        stdout: JSON.stringify({ devices: { ios: [{ udid: simulator.id, state }] } }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (request.args.includes('boot')) {
      hooks.onBoot?.();
      if (hooks.bootFailure) {
        // CoreSimulator's own refusal for a Simulator somebody else booted first (#4791).
        state = 'Booted';
        return { stdout: '', ...hooks.bootFailure };
      }
      state = 'Booted';
    }
    if (request.args.includes('bootstatus')) {
      hooks.onBootstatus?.();
      return { stdout: '', stderr: '', exitCode: hooks.bootstatusExitCode ?? 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const prepareRunner = vi.fn(async () => ({ runner: {}, connectMs: 0, healthCheckMs: 0 }));
  const prewarmRunnerSession = vi.fn(async () => {});
  const interactor = { open: async () => {}, close: async () => {} } as unknown as Interactor;
  const resolveInteractor = vi.fn(async (_device: DeviceInfo) => interactor);
  const base = platformRuntimeHostFixture();
  const host = {
    ...base,
    clock: { ...base.clock, sleep: async () => {} },
    appleTools: { isXcrunAvailable: async () => true, run },
    localInteractors: { resolve: resolveInteractor },
    appleApplications: { ...base.appleApplications, prepareRunner, prewarmRunnerSession },
  } as unknown as PlatformRuntimeHost;
  return { host, calls, prepareRunner, prewarmRunnerSession, resolveInteractor };
}
