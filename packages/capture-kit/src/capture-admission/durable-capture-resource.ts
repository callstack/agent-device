import path from 'node:path';
import {
  adoptStartedDurableCapture,
  type DurableCaptureEnded,
  finishLiveDurableCapture,
  finishRecoveredDurableCapture,
  forceCleanupLiveDurableCapture,
  recoverDurableCaptureResource,
  recoverDurableCaptureResourcesAfterDaemonLock,
  requireDurableCaptureCompletion,
  type AdoptStartedDurableCaptureParams,
  type DurableCaptureFinishIntent,
  type DurableCaptureRecoveryParams,
  type DurableCaptureRecordDefinition,
  type DurableCaptureSessionBinding,
  type DurableCaptureSessionResource,
  type FinishRecoveredDurableCaptureParams,
} from '../durable-capture/index.ts';
import { cleanupDurableCaptureDescriptor } from '../durable-capture/transitions.ts';
import type { LiveResourceHandle } from '@agent-device/contracts/durable-resource';
import type { ResourceOwnershipFence } from '@agent-device/contracts/platform-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DurableCaptureAdmissionLedger } from './durable-capture-admission-ledger.ts';
import {
  createNextDurableCaptureFence,
  listDurableCaptureStartConflicts,
} from './durable-capture-start-preflight.ts';
import { safeSessionName } from '@agent-device/host-kit/session-paths';
import type { DurableSessionResourceKind } from './durable-session-resource-kinds.ts';

export type { DurableCaptureFinishIntent, DurableSessionResourceKind };

type AdoptStartedSessionCaptureParams<K extends string, H extends AsyncDisposable> = Omit<
  AdoptStartedDurableCaptureParams<K, H>,
  'reportUndurableCleanup'
> &
  Readonly<{ admissionLedger: DurableCaptureAdmissionLedger }>;

type SessionCaptureRecoveryParams<K extends string, H extends LiveResourceHandle<C>, C> = Omit<
  DurableCaptureRecoveryParams<K, H, C>,
  'definition' | 'resolveSessionDir'
>;

/** The session binding owns its slot and path; the ledger owns failed-adoption admission. */
export function createDurableCaptureResource<
  K extends DurableSessionResourceKind,
  H extends LiveResourceHandle<C>,
  C,
>(definition: DurableCaptureRecordDefinition<K, C>) {
  const sessionResourcePath = (
    sessionStore: Readonly<{ resolveSessionDir(name: string): string }>,
    sessionName: string,
  ): string => definition.store.resolvePath(sessionStore.resolveSessionDir(sessionName));
  const recoveryParams = (
    params: SessionCaptureRecoveryParams<K, H, C>,
  ): DurableCaptureRecoveryParams<K, H, C> => ({
    definition,
    resolveSessionDir: (sessionId) => path.join(params.sessionsDir, safeSessionName(sessionId)),
    ...params,
  });

  return Object.freeze({
    store: definition.store,
    /** Where this session's record for this resource lives. */
    resourcePath: sessionResourcePath,
    createNextFence(params: {
      admissionLedger: DurableCaptureAdmissionLedger;
      resourcePath: string;
      device: DeviceInfo;
    }): ResourceOwnershipFence {
      return createNextDurableCaptureFence(definition, params);
    },
    adoptStarted(params: AdoptStartedSessionCaptureParams<K, H>): Promise<void> {
      return adoptStartedDurableCapture(
        definition,
        {
          ...params,
          reportUndurableCleanup: (device, outcome) => {
            if (outcome.confirmed) params.admissionLedger.clearUndurableCleanup(device);
            else params.admissionLedger.blockUndurableCleanup(device, outcome.reason);
          },
        },
        definition.store.resolvePath(params.binding.sessionDir),
      );
    },
    async finishLive(params: {
      binding: DurableCaptureSessionBinding<K, H>;
      intent: DurableCaptureFinishIntent;
      confirmedMissing?: () => boolean;
      signal?: AbortSignal;
    }): Promise<C> {
      return requireDurableCaptureCompletion(
        await finishLiveDurableCapture(
          definition,
          params,
          definition.store.resolvePath(params.binding.sessionDir),
        ),
      );
    },
    /** A finish for a kind whose device can prove its native owner ended (screen recording). */
    finishLiveOrEnded(params: {
      binding: DurableCaptureSessionBinding<K, H>;
      intent: DurableCaptureFinishIntent;
      confirmedMissing?: () => boolean;
      signal?: AbortSignal;
      deferBindingClear?: boolean;
      onCompletionCommitted?(): void;
    }): Promise<C | DurableCaptureEnded> {
      return finishLiveDurableCapture(
        definition,
        params,
        definition.store.resolvePath(params.binding.sessionDir),
      );
    },
    finishRecovered(
      params: FinishRecoveredDurableCaptureParams<K, H, C>,
    ): Promise<C | DurableCaptureEnded> {
      return finishRecoveredDurableCapture(definition, params);
    },
    forceCleanupLive(params: { binding: DurableCaptureSessionBinding<K, H> }): Promise<void> {
      return forceCleanupLiveDurableCapture(definition, {
        ...params,
        resourcePath: definition.store.resolvePath(params.binding.sessionDir),
      });
    },
    /** Records external proof that this exact native resource no longer exists. */
    async confirmLiveMissing(params: {
      binding: DurableCaptureSessionBinding<K, H>;
      resource: DurableCaptureSessionResource<K, H>;
    }): Promise<void> {
      await cleanupDurableCaptureDescriptor(definition, {
        envelope: params.resource.envelope,
        resourcePath: definition.store.resolvePath(params.binding.sessionDir),
        cleanup: async () => ({ status: 'already-missing' }),
      });
      params.binding.clear(params.resource);
    },
    recoverAll(params: SessionCaptureRecoveryParams<K, H, C>) {
      return recoverDurableCaptureResourcesAfterDaemonLock(recoveryParams(params));
    },
    recoverOne(params: SessionCaptureRecoveryParams<K, H, C>, resourcePath: string) {
      return recoverDurableCaptureResource(recoveryParams(params), resourcePath);
    },
    /**
     * Finishes the records on `device` that would refuse a start at `resourcePath` and whose
     * session the daemon no longer holds, as their own stop would, and runs exact-owner recovery
     * only for a record that cannot finish. A held session's record belongs to its own stop or
     * close. A record on another device is never recovered through the start device. A record
     * left open still refuses.
     */
    async settleStartConflicts(
      params: Omit<SessionCaptureRecoveryParams<K, H, C>, 'sessionsDir'> &
        Readonly<{
          resourcePath: string;
          device: DeviceInfo;
          holdsSession(sessionId: string): boolean;
        }>,
    ): Promise<void> {
      const { resourcePath, device, holdsSession, ...recovery } = params;
      const conflicts = listDurableCaptureStartConflicts(definition, resourcePath, device);
      for (const record of conflicts.records) {
        if (!record.onStartDevice || holdsSession(record.envelope.sessionId)) continue;
        try {
          await finishRecoveredDurableCapture(definition, {
            resourcePath: record.resourcePath,
            scope: recovery.scope,
            acquireControl: recovery.acquireControl,
          });
        } catch {
          await recoverDurableCaptureResource(
            recoveryParams({ ...recovery, sessionsDir: conflicts.sessionsDir }),
            record.resourcePath,
          );
        }
        // A canceled request leaves the record for the next one instead of refusing as a conflict.
        recovery.scope.signal.throwIfAborted();
      }
    },
  });
}
