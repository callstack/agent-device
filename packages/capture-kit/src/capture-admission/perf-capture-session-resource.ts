import type {
  PerfNativeCaptureCompletion,
  PerfNativeCaptureLiveHandle,
} from '@agent-device/contracts/perf-runtime';
import type { DurableResourceEnvelope } from '@agent-device/contracts/durable-resource-envelope';
import type { PendingTransferGuard } from '@agent-device/contracts/async-lifecycle';
import type {
  ResourceOwnershipFence,
  RuntimeOwnerRef,
} from '@agent-device/contracts/platform-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DurableCaptureSessionBinding } from '../durable-capture/index.ts';
import { createDurableCaptureResource } from './durable-capture-resource.ts';
import type { DurableCaptureFinishIntent } from './durable-capture-resource.ts';
import type { PerfCaptureAdmissionLedger } from './perf-capture-admission-ledger.ts';
import type { AppError } from '@agent-device/kernel/errors';
import {
  decodeEncodedDescriptor,
  createOpenResourceEnvelope,
} from '../durable-resource-envelope.ts';
import { perfCaptureResourceStore } from './perf-capture-resource-store.ts';

export const perfCaptureDurableResource = createDurableCaptureResource<
  'perf-capture',
  PerfNativeCaptureLiveHandle,
  PerfNativeCaptureCompletion
>({
  resourceKind: 'perf-capture',
  displayName: 'perf capture',
  store: perfCaptureResourceStore,
  completionMetadata: (completion) => ({
    kind: typeof completion.kind === 'string' ? completion.kind : 'unknown',
    mode: typeof completion.mode === 'string' ? completion.mode : 'unknown',
    ...(typeof completion.outPath === 'string' ? { outPath: completion.outPath } : {}),
  }),
  // ADR 0024 rule 6: a stop that could not pull its trace leaves the profiler artifact where the
  // next `perf stop` looks, and this kind's forced cleanup removes exactly that path.
  failedFinishPolicy: 'preserve-retry-material',
  messages: {
    noActive: 'no active native perf capture',
    cleanupPendingHint:
      'Keep perf-capture.resource.json and retry stop through its exact runtime owner.',
  },
});

export function adoptStartedPerfCapture(params: {
  admissionLedger: PerfCaptureAdmissionLedger;
  binding: DurableCaptureSessionBinding<'perf-capture', PerfNativeCaptureLiveHandle>;
  device: DeviceInfo;
  owner: RuntimeOwnerRef;
  fence: ResourceOwnershipFence;
  pendingHandle: PendingTransferGuard<PerfNativeCaptureLiveHandle>;
  envelope: DurableResourceEnvelope<'perf-capture'>;
  throwIfCanceled(): void;
}): Promise<void> {
  return perfCaptureDurableResource.adoptStarted(params);
}

export function retainFailedPerfCaptureStart(
  params: Pick<
    Parameters<typeof adoptStartedPerfCapture>[0],
    'admissionLedger' | 'binding' | 'device' | 'owner' | 'fence'
  > & { resourcePath: string; failure: AppError },
): void {
  const { binding, device, owner, fence, failure, resourcePath, admissionLedger } = params;
  const descriptor = decodeEncodedDescriptor(failure.details?.descriptor);
  if (binding.canPersist() && descriptor) {
    try {
      const prior = perfCaptureResourceStore.read(resourcePath);
      if (
        prior.status === 'missing' ||
        (prior.status === 'decoded' &&
          prior.envelope.lifecycle === 'completed' &&
          prior.envelope.fence.generation < fence.generation)
      ) {
        const envelope = createOpenResourceEnvelope('perf-capture', {
          device,
          owner,
          input: { sessionId: binding.address, fence },
          descriptor,
        });
        perfCaptureResourceStore.write(resourcePath, {
          ...envelope,
          metadata: { phase: 'cleanup-pending', cleanupStatus: 'cleanup-pending' },
        });
        return;
      }
    } catch {
      // A failed publication still requires the process-local admission block.
    }
  }
  admissionLedger.blockUndurableCleanup(device, failure.message);
}

export function finishLivePerfCapture(params: {
  binding: DurableCaptureSessionBinding<'perf-capture', PerfNativeCaptureLiveHandle>;
  intent: DurableCaptureFinishIntent;
}): Promise<PerfNativeCaptureCompletion> {
  return perfCaptureDurableResource.finishLive(params);
}
