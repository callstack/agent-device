import type { DurableResourceEnvelope } from '@agent-device/contracts/durable-resource-envelope';
import type { LiveResourceHandle } from '@agent-device/contracts/durable-resource';
import type { PlatformRequestScope } from '@agent-device/contracts/platform-runtime-host';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
import {
  acquireDurableCaptureRecoveryAuthorityBeforeDeadline,
  type DurableCaptureRecoveryControl,
} from './recovery-authority.ts';
import { DURABLE_CAPTURE_REFUSAL_REASONS, withDurableCaptureResourceFence } from './fence.ts';
import type { DurableCaptureRecordDefinition } from './definition.ts';
import { capitalizeDurableCaptureLabel, durableCaptureDiagnosticPrefix } from './labels.ts';
import {
  type DurableCaptureEnded,
  finishDurableCaptureHandle,
  missingOutcomeMetadata,
  transitionFinishOutcome,
  transitionTerminalDurableCapture,
} from './transitions.ts';

const DEFAULT_FINISH_RECOVERY_DEADLINE_MS = 5_000;

export type FinishRecoveredDurableCaptureParams<
  K extends string,
  H extends LiveResourceHandle<C>,
  C,
> = Readonly<{
  resourcePath: string;
  scope: PlatformRequestScope;
  acquireControl(
    envelope: DurableResourceEnvelope<K>,
    scope: PlatformRequestScope,
  ): Promise<DurableCaptureRecoveryControl<K, H, C>>;
  deadlineMs?: number;
}>;

export async function finishRecoveredDurableCapture<
  K extends string,
  H extends LiveResourceHandle<C>,
  C,
>(
  definition: DurableCaptureRecordDefinition<K, C>,
  params: FinishRecoveredDurableCaptureParams<K, H, C>,
): Promise<C | DurableCaptureEnded> {
  const record = definition.store.read(params.resourcePath);
  if (record.status !== 'decoded' || record.envelope.lifecycle !== 'open') {
    throw noRecoverableResource(definition, record.status);
  }
  const envelope = record.envelope;
  const authority = await acquireDurableCaptureRecoveryAuthorityBeforeDeadline({
    displayName: definition.displayName,
    envelope,
    scope: params.scope,
    deadlineMs: params.deadlineMs ?? DEFAULT_FINISH_RECOVERY_DEADLINE_MS,
    acquireControl: params.acquireControl,
    onLateCleanupFailure: (phase, cleanupError, primaryError) =>
      params.scope.diagnostics.emit({
        level: 'error',
        phase: `${durableCaptureDiagnosticPrefix(definition.resourceKind)}_recovery_${phase}`,
        data: {
          resourcePath: params.resourcePath,
          error: errorMessage(cleanupError),
          primaryError: errorMessage(primaryError),
        },
      }),
  });
  try {
    switch (authority.reattached.status) {
      case 'active':
        return await finishDurableCaptureHandle(definition, {
          handle: authority.reattached.handle,
          fence: envelope.fence,
          resourcePath: params.resourcePath,
          intent: 'capture',
          signal: params.scope.signal,
        });
      case 'completed': {
        const { result, cleanup } = authority.reattached;
        await withDurableCaptureResourceFence({
          store: definition.store,
          resourcePath: params.resourcePath,
          expected: envelope.fence,
          // The record committed while this recovery was acquiring authority. It holds the export the
          // caller is being served, so this attempt writes nothing of its own.
          onCompleted: () => undefined,
          run: async (lease) => {
            transitionFinishOutcome(definition, lease, {
              status: 'completed',
              result,
              cleanup,
              alreadyCompleted: true,
            });
          },
        });
        return result;
      }
      case 'missing': {
        const missing = authority.reattached;
        if (missing.cause === undefined)
          throw new AppError(
            'COMMAND_FAILED',
            `${capitalizeDurableCaptureLabel(definition.displayName)} is missing`,
            {
              reason: DURABLE_CAPTURE_REFUSAL_REASONS.missing.reason,
              hint: definition.messages.missingHint ?? definition.messages.cleanupPendingHint,
            },
          );
        await transitionTerminalDurableCapture(definition.store, {
          resourcePath: params.resourcePath,
          envelope,
          metadata: missingOutcomeMetadata(missing.cause),
          cleanup: missing.cleanup,
        });
        return { status: 'ended', cause: missing.cause };
      }
      case 'unreattachable':
        // A user stop never disposes of what it could not reattach: the record and the native
        // evidence stay for a retry, and only a dead owner's recovery may discard them.
        throw new AppError(
          'COMMAND_FAILED',
          authority.reattached.message ??
            `${capitalizeDurableCaptureLabel(definition.displayName)} cannot be reattached`,
          {
            reason: authority.reattached.reason,
            // Only the platform knows whether its own recovery confirms disposal of what it refused.
            hint: authority.reattached.hint ?? definition.messages.cleanupPendingHint,
          },
        );
    }
  } finally {
    await authority.control[Symbol.asyncDispose]();
  }
}

function noRecoverableResource(
  definition: DurableCaptureRecordDefinition<string, unknown>,
  status: 'missing' | 'decoded' | 'unreattachable',
): AppError {
  return new AppError(
    'INVALID_ARGS',
    status === 'missing'
      ? definition.messages.noActive
      : `${capitalizeDurableCaptureLabel(definition.displayName)} recovery record is not open`,
  );
}
