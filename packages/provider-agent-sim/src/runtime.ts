import { setTimeout as sleep } from 'node:timers/promises';

import {
  applicationLifecycleOperationFacts,
  availableApplicationLifecycleOperations,
} from '@agent-device/contracts/application-lifecycle-runtime';
import {
  bindDirectApplicationLifecycle,
  bindProviderApplicationLifecycleInteractor,
} from '@agent-device/contracts/application-lifecycle-interaction';
import type {
  DeviceLease,
  LeaseLifecycleContext,
  ProviderDeviceRuntime,
} from '@agent-device/contracts/device';
import type { RunnerContext } from '@agent-device/contracts/interactor-types';
import {
  providerRuntimeOwner,
  sameRuntimeOwner,
  unavailableFact,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOwner } from '@agent-device/contracts/platform-runtime-operations';
import {
  createFullyUnavailablePlatformRuntimeFacts,
  createUnavailablePlatformRuntimeFacts,
} from '@agent-device/contracts/platform-runtime-unavailable';
import {
  bindProviderScreenshotInteractor,
  defaultCaptureOnly,
  screenshotRuntimeOperationFacts,
} from '@agent-device/contracts/screenshot-runtime';
import {
  type SnapshotRuntimeHost,
  bindProviderSnapshotInteractor,
  snapshotRuntimeOperationFacts,
} from '@agent-device/contracts/snapshot-runtime';
import {
  bindProviderTouchInteractor,
  touchRuntimeOperationFacts,
} from '@agent-device/contracts/touch-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';

import { createSnapshotReader } from './snapshot.ts';
import { phoneInteractor, PROVIDER, selectedPhone, type Run } from './phone.ts';

const owner = providerRuntimeOwner(PROVIDER, 'local');
const available = Object.freeze({ available: true } as const);
const refused = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This operation is unavailable on agent-sim.',
);
const touch = touchRuntimeOperationFacts({
  unsupported: refused,
  tap: available,
  longPress: available,
  fill: refused,
});

function factsFor(device: DeviceInfo) {
  const base = createUnavailablePlatformRuntimeFacts(device, owner, {
    ...createFullyUnavailablePlatformRuntimeFacts(refused),
    lifecycle: applicationLifecycleOperationFacts({
      resolveOpenTarget: available,
      prepareApplicationOpen: available,
      openApplication: available,
      closeApplication: available,
      finalizeApplicationClose: available,
      applyRuntimeHints: refused,
      clearRuntimeHints: refused,
      prepareAppleRunner: refused,
      configureProviderPortReverse: refused,
    }),
  });
  return Object.freeze({
    device: base.device,
    operations: Object.freeze({
      ...base.operations,
      ...touch,
      ensureReady: available,
      ...snapshotRuntimeOperationFacts({
        capture: available,
        customActions: refused,
        withoutActiveApp: available,
      }),
      ...screenshotRuntimeOperationFacts({ capture: available }),
    }),
  });
}

function ownsDevice(device: DeviceInfo) {
  return (
    device.platform === 'apple' &&
    device.appleOs === 'ios' &&
    device.kind === 'simulator' &&
    device.id === PROVIDER + ':' + device.name
  );
}

type Attachment = {
  device: DeviceInfo;
  lifetime: AbortController;
  readSnapshot: ReturnType<typeof createSnapshotReader>;
};

export function createRuntime(run: Run) {
  const leases = new Map<string, Attachment>();
  const pending = new Map<string, AbortController>();
  let stopped = false;

  function find(device: DeviceInfo) {
    if (!ownsDevice(device)) return undefined;
    return [...leases.values()].find((entry) => entry.device.id === device.id);
  }

  async function allocate(lease: DeviceLease, context?: LeaseLifecycleContext) {
    if (lease.leaseProvider !== PROVIDER) return undefined;
    if (lease.backend !== 'ios-instance' && lease.backend !== 'ios-simulator') {
      throw new AppError('UNSUPPORTED_OPERATION', 'agent-sim requires an iOS lease.');
    }
    if (stopped) throw new AppError('COMMAND_FAILED', 'The agent-sim provider has stopped.');
    const { leaseId } = lease;
    const requested = context?.flags?.device;
    if (requested !== undefined && typeof requested !== 'string') {
      throw new AppError('INVALID_ARGS', 'Use the name from agent-sim status.');
    }
    const existing = leases.get(leaseId);
    if (existing && (requested === undefined || existing.device.name === requested)) {
      return { device: existing.device };
    }
    if (existing || pending.has(leaseId)) {
      throw new AppError('DEVICE_IN_USE', 'This lease already has an agent-sim phone.');
    }
    const lifetime = new AbortController();
    pending.set(leaseId, lifetime);
    try {
      const signal = context?.signal
        ? AbortSignal.any([lifetime.signal, context.signal])
        : lifetime.signal;
      const status = await run(['status'], signal);
      signal.throwIfAborted();
      const device = selectedPhone(status, requested);
      if (find(device)) {
        throw new AppError('DEVICE_IN_USE', 'Another lease holds this agent-sim phone.');
      }
      leases.set(leaseId, { device, lifetime, readSnapshot: createSnapshotReader() });
      return { device };
    } finally {
      pending.delete(leaseId);
    }
  }

  function retire(leaseId: string) {
    pending.get(leaseId)?.abort();
    leases.get(leaseId)?.lifetime.abort();
    leases.delete(leaseId);
  }

  async function shutdown() {
    stopped = true;
    for (const id of pending.keys()) retire(id);
    for (const id of leases.keys()) retire(id);
  }

  function interactor(entry: Attachment | undefined, signal?: AbortSignal) {
    if (!entry || entry.lifetime.signal.aborted) return undefined;
    const lifetime = entry.lifetime.signal;
    return phoneInteractor(
      run,
      entry.device.name,
      signal ? AbortSignal.any([lifetime, signal]) : lifetime,
      entry.readSnapshot,
    );
  }

  const runtime = {
    provider: PROVIDER,
    ownsDevice,
    shutdown,
    getInteractor: (device, context?: RunnerContext) => interactor(find(device), context?.signal),
    leaseLifecycle: {
      allocate,
      async release(lease) {
        if (lease.leaseProvider !== PROVIDER) return undefined;
        retire(lease.leaseId);
        return { release: 'confirmed' as const };
      },
    },
    async deviceInventoryProvider(request) {
      if (request.leaseProvider !== PROVIDER) return null;
      const entry = request.leaseId && leases.get(request.leaseId);
      return entry ? [entry.device] : [];
    },
  } satisfies ProviderDeviceRuntime;

  async function loadRuntime({
    snapshot,
  }: {
    snapshot: Pick<SnapshotRuntimeHost, 'presentIosAcquisition'>;
  }): Promise<PlatformRuntimeOwner> {
    return {
      owner,
      ownsDevice,
      shutdown,
      inspectFacts: async (device) => factsFor(device),
      async bind({ device, scope: { signal }, intent }) {
        if (
          !ownsDevice(device) ||
          (intent.kind === 'exact-owner' && !sameRuntimeOwner(intent.owner, owner))
        ) {
          throw new AppError('UNSUPPORTED_OPERATION', 'Expected the agent-sim owner.');
        }
        const entry = find(device);
        if (!entry) throw new AppError('DEVICE_NOT_FOUND', 'No active agent-sim lease.');
        const resolveInteractor = (context: RunnerContext) =>
          interactor(entry, context.signal ?? signal);
        const binding = { device, signal, resolveInteractor };
        const facts = factsFor(device);
        const lifecycle = bindDirectApplicationLifecycle({
          owner: PROVIDER,
          openTargetIdentity: 'bundle-id',
          closeBeforeRelaunch: true,
          binding: bindProviderApplicationLifecycleInteractor(binding),
        });
        return Object.freeze({
          device,
          owner,
          facts,
          operations: Object.freeze({
            ensureReady: async () => {
              entry.lifetime.signal.throwIfAborted();
              return device;
            },
            ...availableApplicationLifecycleOperations(lifecycle, facts.operations),
            ...bindProviderSnapshotInteractor({
              ...binding,
              presentIosAcquisition: snapshot.presentIosAcquisition,
            }),
            ...bindProviderScreenshotInteractor({
              ...binding,
              captureCapabilities: defaultCaptureOnly(PROVIDER),
            }),
            ...bindProviderTouchInteractor({
              ...binding,
              facts: touch,
              pause: (ms) => sleep(ms, undefined, { signal }),
            }),
          }),
          [Symbol.asyncDispose]: async () => undefined,
        });
      },
    };
  }
  return { runtime, platformModule: { owner, loadRuntime } };
}
