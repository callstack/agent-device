import { setTimeout as sleep } from 'node:timers/promises';

import { createProviderAppLogOperations } from '@agent-device/capture-kit/provider-app-log';
import {
  applicationLifecycleOperationFacts,
  availableApplicationLifecycleOperations,
} from '@agent-device/contracts/application-lifecycle-runtime';
import {
  bindDirectApplicationLifecycle,
  bindProviderApplicationLifecycleInteractor,
} from '@agent-device/contracts/application-lifecycle-interaction';
import {
  BACK_INTERACTOR_OPERATIONS,
  backRuntimeOperationFacts,
} from '@agent-device/contracts/back-runtime';
import type { DeviceLease, LeaseLifecycleContext } from '@agent-device/contracts/device';
import {
  bindProviderFocusInteractor,
  focusRuntimeOperationFacts,
} from '@agent-device/contracts/focus-runtime';
import {
  bindAdmittedProviderInteractorOperations,
  type InteractorOperationDefinition,
} from '@agent-device/contracts/interactor-operation-binding';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import {
  providerRuntimeOwner,
  sameRuntimeOwner,
  unavailableFact,
  type DeviceBinding,
  type RuntimeFacts,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import { createUnavailablePlatformRuntimeFacts } from '@agent-device/contracts/platform-runtime-unavailable';
import {
  bindProviderScreenshotInteractor,
  screenshotRuntimeOperationFacts,
  defaultCaptureOnly,
} from '@agent-device/contracts/screenshot-runtime';
import {
  bindProviderScrollInteractor,
  scrollRuntimeOperationFacts,
} from '@agent-device/contracts/scroll-runtime';
import {
  bindProviderSnapshotInteractor,
  snapshotRuntimeOperationFacts,
} from '@agent-device/contracts/snapshot-runtime';
import {
  bindProviderTouchInteractor,
  touchRuntimeOperationFacts,
} from '@agent-device/contracts/touch-runtime';
import {
  TV_REMOTE_INTERACTOR_OPERATIONS,
  tvRemoteRuntimeOperationFacts,
} from '@agent-device/contracts/tv-remote-runtime';
import {
  bindProviderTypeTextInteractor,
  typeTextRuntimeOperationFacts,
} from '@agent-device/contracts/type-text-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';

import { appLogDescriptorCodec } from './app-log-descriptor.ts';
import { supportedRemoteButtons } from './keys.ts';
import { createPageInteractor, detachPage, finishTeardown } from './page-interactor.ts';
import { runTvOperation, type TvPlatform, type TvSession } from './tv.ts';

const INSTANCE = 'local';
/** The interactor families a TV admits an operation of; every other family stays refused. */
const TV_INTERACTOR_OPERATIONS: readonly InteractorOperationDefinition<PlatformRuntimeOperations>[] =
  [...BACK_INTERACTOR_OPERATIONS, ...TV_REMOTE_INTERACTOR_OPERATIONS];
const available = Object.freeze({ available: true } as const);

type Owner = ReturnType<typeof providerRuntimeOwner>;

export type TvRuntimeHost = Readonly<{
  createError(code: string, message: string, details?: Record<string, unknown>): Error;
}>;

type LeasedTv = Readonly<{ id: string; name: string }>;

// agent-device has a fixed platform list and leases only ios/android/harmonyos devices, so a TV
// enters as an Android TV device that its provider owns end to end.
function tvDevice(platform: TvPlatform, tv: LeasedTv): DeviceInfo {
  return {
    platform: 'android',
    id: `${platform.provider}:${tv.id}`,
    name: tv.name,
    kind: 'device',
    target: 'tv',
    booted: true,
  };
}

function tvFacts(platform: TvPlatform, device: DeviceInfo, owner: Owner) {
  const refused = unavailableFact(
    PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
    `Not supported on ${platform.label}.`,
  );
  const refusedByDefault = createUnavailablePlatformRuntimeFacts(device, owner, {
    appLog: refused,
    network: refused,
    screenshot: refused,
    viewport: refused,
    focus: refused,
    gesture: refused,
    scroll: refused,
    typeText: refused,
    touch: refused,
    elementText: refused,
    back: refused,
    orientation: refused,
    fold: refused,
    telephony: refused,
    tvRemote: refused,
    keyboard: refused,
    voiceOver: refused,
    clipboard: refused,
    systemButton: refused,
    triggerAppEvent: refused,
    settings: refused,
    readAlert: refused,
    awaitAlert: refused,
    acceptAlert: refused,
    dismissAlert: refused,
    microphone: refused,
    audioProbeCapture: refused,
    audioProbeQuery: refused,
    lifecycle: applicationLifecycleOperationFacts({
      resolveOpenTarget: available,
      prepareApplicationOpen: available,
      openApplication: available,
      applyRuntimeHints: refused,
      clearRuntimeHints: refused,
      closeApplication: available,
      finalizeApplicationClose: available,
      prepareAppleRunner: refused,
      configureProviderPortReverse: refused,
    }),
  });
  const touchFacts = touchRuntimeOperationFacts({
    unsupported: refused,
    tap: available,
    longPress: available,
    hover: available,
    fill: available,
  });
  const operations = Object.freeze({
    ...refusedByDefault.operations,
    ...snapshotRuntimeOperationFacts({
      capture: available,
      customActions: refused,
      withoutActiveApp: refused,
    }),
    ...screenshotRuntimeOperationFacts({ capture: available }),
    ...touchFacts,
    ...focusRuntimeOperationFacts({ focus: available }),
    ...typeTextRuntimeOperationFacts({ type: available }),
    ...scrollRuntimeOperationFacts({ scroll: available }),
    ...backRuntimeOperationFacts({ back: available }),
    ...tvRemoteRuntimeOperationFacts({
      tvRemote: available,
      buttonSupport: {
        supported: supportedRemoteButtons(platform.remoteKeys),
        unsupported: refused,
      },
    }),
    appLogInspect: available,
    appLogDoctor: available,
    appLogStart: available,
    appLogReattach: available,
    appLogCleanup: available,
    listApps: available,
    appState: available,
    ensureReady: available,
    bootTarget: available,
  });
  return {
    touchFacts,
    facts: Object.freeze({
      device: refusedByDefault.device,
      operations,
    }) satisfies RuntimeFacts<PlatformRuntimeOperations>,
  };
}

export function createTvRuntime(platform: TvPlatform, host: TvRuntimeHost) {
  const { provider, label } = platform;
  const devicePrefix = `${provider}:`;
  const sessions = new Map<string, TvSession>();
  const leases = new Map<string, LeasedTv>();
  const allocations = new Map<string, Promise<{ device: DeviceInfo }>>();
  const owner = providerRuntimeOwner(provider, INSTANCE);

  const ownsDevice = (device: DeviceInfo) => device.id.startsWith(devicePrefix);
  const tvId = (device: DeviceInfo) => device.id.slice(devicePrefix.length);
  const sessionFor = (device: DeviceInfo) => {
    const session = ownsDevice(device) ? sessions.get(tvId(device)) : undefined;
    return session?.retirementAbort.signal.aborted ? undefined : session;
  };
  const getInteractor = (device: DeviceInfo, context?: RunnerContext): Interactor | undefined => {
    const session = sessionFor(device);
    return session && createPageInteractor(session, platform.remoteKeys, context?.signal);
  };

  let shuttingDown = false;
  const refuseWhileShuttingDown = () => {
    if (shuttingDown) {
      throw host.createError('COMMAND_FAILED', `The ${label} runtime is shutting down`);
    }
  };

  async function allocate(lease: DeviceLease, context?: LeaseLifecycleContext) {
    if (lease.leaseProvider !== provider) return undefined;
    refuseWhileShuttingDown();
    const { leaseId } = lease;
    const leased = leases.get(leaseId);
    if (leased && !sessions.get(leased.id)?.retirementAbort.signal.aborted) {
      return { device: tvDevice(platform, leased) };
    }
    const existing = allocations.get(leaseId);
    if (existing) return await existing;
    const flagDevice = context?.flags?.device;
    const pending: Promise<{ device: DeviceInfo }> = Promise.resolve().then(async () => {
      const tv = await platform.connectTv(typeof flagDevice === 'string' ? flagDevice : undefined);
      refuseWhileShuttingDown();
      if (allocations.get(leaseId) !== pending) {
        throw host.createError('COMMAND_FAILED', `The ${label} TV lease ended during allocation`);
      }
      if (sessions.has(tv.id) || leases.has(leaseId)) {
        throw host.createError('DEVICE_IN_USE', `${label} TV ${tv.id} is held by another lease`, {
          hint: 'Disconnect the session that holds the TV, or wait for its lease to expire.',
        });
      }
      sessions.set(tv.id, {
        tv,
        label,
        logs: new Map(),
        operations: new Set(),
        removals: new Map(),
        retirementAbort: new AbortController(),
      });
      const entry = { id: tv.id, name: tv.name };
      leases.set(leaseId, entry);
      return { device: tvDevice(platform, entry) };
    });
    allocations.set(leaseId, pending);
    try {
      return await pending;
    } finally {
      if (allocations.get(leaseId) === pending) allocations.delete(leaseId);
    }
  }

  async function releaseLease(leaseId: string) {
    allocations.delete(leaseId);
    const leased = leases.get(leaseId);
    if (!leased) return;
    const session = sessions.get(leased.id)!;
    if (!session.releaseAttempt) {
      session.releaseAttempt = Promise.resolve().then(async () => {
        try {
          // CDP disconnect rejects pending replies. Vendor commands and local capture work
          // settle on their own promises.
          detachPage(session);
          await Promise.allSettled(session.operations);
          await finishTeardown(session);
          sessions.delete(leased.id);
          leases.delete(leaseId);
        } finally {
          session.releaseAttempt = undefined;
        }
      });
      session.retirementAbort.abort();
    }
    await session.releaseAttempt;
  }

  async function release(lease: DeviceLease) {
    if (lease.leaseProvider !== provider) return undefined;
    await releaseLease(lease.leaseId);
    return { release: 'confirmed' as const };
  }

  const runtime = {
    provider,
    leaseLifecycle: { allocate, release },
    deviceInventoryProvider: async (request: { leaseProvider?: string; leaseId?: string }) => {
      if (request.leaseProvider !== provider || !request.leaseId) return null;
      const leased = leases.get(request.leaseId);
      return leased && !sessions.get(leased.id)?.retirementAbort.signal.aborted
        ? [tvDevice(platform, leased)]
        : null;
    },
    ownsDevice,
    getInteractor,
    shutdown: async () => {
      shuttingDown = true;
      await Promise.allSettled([...leases.keys()].map(releaseLease));
    },
  };

  const context: TvRuntimeContext = {
    platform,
    owner,
    ownsDevice,
    tvId,
    sessionFor,
  };
  const platformModule = Object.freeze({
    owner,
    loadRuntime: async (platformHost: PlatformRuntimeHost): Promise<PlatformRuntimeOwner> =>
      createTvPlatformRuntime(context, platformHost),
  });

  return { runtime, platformModule };
}

type TvRuntimeContext = Readonly<{
  platform: TvPlatform;
  owner: Owner;
  ownsDevice(device: DeviceInfo): boolean;
  tvId(device: DeviceInfo): string;
  sessionFor(device: DeviceInfo): TvSession | undefined;
}>;

function createTvPlatformRuntime(
  { platform, owner, ownsDevice, tvId, sessionFor }: TvRuntimeContext,
  host: PlatformRuntimeHost,
): PlatformRuntimeOwner {
  const { provider, label } = platform;
  const transport = `${provider}-cdp`;
  const codec = appLogDescriptorCodec(transport, label);
  return Object.freeze({
    owner,
    ownsDevice,
    inspectFacts: async (device) => tvFacts(platform, device, owner).facts,
    bind: async (request) => {
      if (request.intent.kind === 'exact-owner' && !sameRuntimeOwner(request.intent.owner, owner)) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          `${label} runtime owner identity does not match`,
        );
      }
      const { device } = request;
      const { signal } = request.scope;
      const { facts, touchFacts } = tvFacts(platform, device, owner);
      const boundSession = sessionFor(device);
      const activeSession = () =>
        boundSession?.retirementAbort.signal.aborted ? undefined : boundSession;
      const resolveInteractor = () => {
        const session = activeSession();
        return session && createPageInteractor(session, platform.remoteKeys, signal);
      };
      const requireSession = () => {
        const session = activeSession();
        if (!session) {
          throw new AppError(
            'COMMAND_FAILED',
            `${label} TV ${tvId(device)} has no active session`,
            {
              hint: `Run connect ${provider}, then open <appId>.`,
            },
          );
        }
        return session;
      };
      const logReader = (session: TvSession) => ({
        readLogs: async (appBundleId: string, lineLimit: number) =>
          session.logs.get(appBundleId)?.tail(lineLimit) ?? '',
        [Symbol.asyncDispose]: async () => undefined,
      });
      const appLogs = createProviderAppLogOperations({
        host,
        device,
        owner,
        signal,
        provider: label,
        backend: 'android',
        sessionCheck: `${provider}SessionAvailable`,
        unavailableMessage: `${label} app logs require an active session. Run open <appId> first.`,
        codec,
        openCurrent: async () => {
          const session = activeSession();
          return session?.page ? logReader(session) : undefined;
        },
        describe: (_reader, target) => ({
          transport,
          tv: tvId(device),
          appBundleId: target.appBundleId,
          outputPath: target.outputPath,
          ...(target.lifetimeId === undefined ? {} : { lifetimeId: target.lifetimeId }),
        }),
        matchesDevice: (descriptor) => descriptor.tv === tvId(device),
        reconnect: async (descriptor) => {
          const session = activeSession();
          return session?.page && session.appId === descriptor.appBundleId
            ? { status: 'opened', reader: logReader(session) }
            : { status: 'missing' };
        },
      });
      const lifecycle = bindDirectApplicationLifecycle({
        owner: label,
        openTargetIdentity: 'bundle-id',
        // The page interactor relaunches the TV app itself when asked to terminate it.
        closeBeforeRelaunch: false,
        binding: bindProviderApplicationLifecycleInteractor({ device, signal, resolveInteractor }),
      });
      const appOperations: Pick<PlatformRuntimeOperations, 'listApps' | 'appState'> = {
        listApps: async () => {
          const session = requireSession();
          return await runTvOperation(session, () => session.tv.listApps({ signal }));
        },
        appState: async () => {
          const session = requireSession();
          return await runTvOperation(session, async () => ({
            package: await visibleAttachedApp(session),
          }));
        },
      };
      return Object.freeze({
        device,
        owner,
        facts,
        operations: Object.freeze({
          ensureReady: async () => device,
          bootTarget: async () => device,
          ...appLogs,
          ...appOperations,
          ...availableApplicationLifecycleOperations(lifecycle, facts.operations),
          ...bindProviderSnapshotInteractor({
            device,
            signal,
            resolveInteractor,
            presentIosAcquisition: host.snapshot.presentIosAcquisition,
          }),
          ...bindProviderScreenshotInteractor({
            device,
            signal,
            resolveInteractor,
            captureCapabilities: defaultCaptureOnly('a TV target captures through CDP'),
          }),
          ...bindProviderTouchInteractor({
            device,
            signal,
            resolveInteractor,
            facts: touchFacts,
            pause: async (milliseconds) => await sleep(milliseconds, undefined, { signal }),
          }),
          ...bindProviderFocusInteractor({ device, signal, resolveInteractor }),
          ...bindProviderTypeTextInteractor({ device, signal, resolveInteractor }),
          ...bindProviderScrollInteractor({ device, signal, resolveInteractor }),
          ...bindAdmittedProviderInteractorOperations({
            operations: TV_INTERACTOR_OPERATIONS,
            device,
            signal,
            resolveInteractor,
            facts: facts.operations,
          }),
        }),
        [Symbol.asyncDispose]: async () => undefined,
      }) satisfies DeviceBinding<PlatformRuntimeOperations>;
    },
    shutdown: async () => undefined,
  });
}

async function visibleAttachedApp({ page, appId }: TvSession) {
  if (!page || !appId) return undefined;
  const state = await page.evaluate<string>('document.visibilityState').catch(() => undefined);
  return state === 'visible' ? appId : undefined;
}
