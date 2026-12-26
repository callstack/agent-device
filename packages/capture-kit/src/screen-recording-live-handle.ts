import { AppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import {
  type CleanupOutcome,
  type DurableCaptureProgress,
  type FinishOutcome,
  isConfirmedCleanup,
  createRetryableCleanup,
} from '@agent-device/contracts/durable-resource';
import type {
  RecordingGestureEvent,
  RecordingMarker,
  ScreenRecordingCompletion,
  ScreenRecordingLiveHandle,
  ScreenRecordingLiveSnapshot,
} from '@agent-device/contracts/screen-recording-runtime';
import type { GestureReferenceFrame } from '@agent-device/contracts/scroll-gesture';

/**
 * What a backend owes a recording. `finish` receives the manifest the stop may write checkpoints
 * into (ADR 0024 2.3): a backend that sequences its stop through the shared steps gets the
 * checkpoints, the re-signal rule, and the refusal to finalize a recorder's own path in place for
 * free, and one that owns its finish keeps its own order until it migrates.
 */
export type ScreenRecordingLiveHandleImplementation = Readonly<{
  finish(
    snapshot: ScreenRecordingLiveSnapshot,
    progress?: DurableCaptureProgress,
    signal?: AbortSignal,
  ): Promise<FinishOutcome<ScreenRecordingCompletion>>;
  forceCleanup(
    snapshot: ScreenRecordingLiveSnapshot,
    signal?: AbortSignal,
  ): Promise<CleanupOutcome>;
}>;

/** Owns mutable recording telemetry without leaking it into daemon session state. */
export function createScreenRecordingLiveHandle(
  initial: ScreenRecordingLiveSnapshot,
  implementation: ScreenRecordingLiveHandleImplementation,
): ScreenRecordingLiveHandle {
  let snapshot = freezeSnapshot(initial);
  let finish: Promise<FinishOutcome<ScreenRecordingCompletion>> | undefined;
  let terminalRequested = false;
  // Once a finish or a cleanup has been asked for, the recording no longer accepts telemetry.
  const terminal = (): boolean => terminalRequested;
  const finishRecording = (progress?: DurableCaptureProgress, signal?: AbortSignal) => {
    // Only a finished recording stays memoized. A finish the host refused has to be re-driven
    // by the next `record stop`, which is how a recording recovers without a daemon restart.
    terminalRequested = true;
    finish ??= implementation.finish(snapshot, progress, signal).then(
      (outcome) => {
        if (outcome.status === 'cleanup-pending') finish = undefined;
        return outcome;
      },
      (error: unknown) => {
        finish = undefined;
        throw error;
      },
    );
    return finish;
  };
  const clean = (signal?: AbortSignal) =>
    finish
      ? finish.then(
          // A completed or ended finish already settled the native recording.
          async (outcome) =>
            outcome.status === 'cleanup-pending'
              ? await implementation.forceCleanup(snapshot, signal)
              : ({ status: 'cleaned' } as const),
          async () => await implementation.forceCleanup(snapshot, signal),
        )
      : implementation.forceCleanup(snapshot, signal);
  return Object.freeze({
    inspect: () => snapshot,
    appendGestureEvents: (events: readonly RecordingGestureEvent[]) => {
      if (events.length === 0 || terminal()) return;
      snapshot = freezeSnapshot({
        ...snapshot,
        gestureEvents: [...snapshot.gestureEvents, ...events],
      });
    },
    appendMarker: (marker: RecordingMarker) => {
      if (terminal()) return;
      snapshot = freezeSnapshot({
        ...snapshot,
        markers: [...(snapshot.markers ?? []), Object.freeze({ ...marker })],
      });
    },
    setTouchReferenceFrame: (touchReferenceFrame: GestureReferenceFrame | undefined) => {
      if (terminal()) return;
      snapshot = freezeSnapshot({
        ...snapshot,
        ...(touchReferenceFrame ? { touchReferenceFrame } : {}),
      });
    },
    setRunnerSessionId: (runnerSessionId: string) => {
      if (terminal() || runnerSessionId.trim().length === 0) return;
      snapshot = freezeSnapshot({ ...snapshot, runnerSessionId });
    },
    invalidate: (invalidatedReason: string) => {
      if (terminal() || snapshot.invalidatedReason) return;
      snapshot = freezeSnapshot({ ...snapshot, invalidatedReason });
    },
    skipOverlay: () => {
      if (terminal() || snapshot.overlaySkipped) return;
      snapshot = freezeSnapshot({ ...snapshot, overlaySkipped: true });
    },
    finish: finishRecording,
    ...createRetryableCleanup((signal) => {
      terminalRequested = true;
      return clean(signal);
    }, assertConfirmedCleanup),
  });
}

function freezeSnapshot(snapshot: ScreenRecordingLiveSnapshot): ScreenRecordingLiveSnapshot {
  return Object.freeze({
    ...snapshot,
    gestureEvents: Object.freeze([...snapshot.gestureEvents]),
    ...(snapshot.markers === undefined
      ? {}
      : { markers: Object.freeze(snapshot.markers.map((marker) => Object.freeze({ ...marker }))) }),
  });
}

function assertConfirmedCleanup(outcome: CleanupOutcome, cause?: unknown): void {
  if (isConfirmedCleanup(outcome)) return;
  throw new AppError(
    'COMMAND_FAILED',
    outcome.message ?? 'Screen recording cleanup could not be confirmed',
    {
      reason: outcome.reason,
      retriable: outcome.reason !== DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
      hint:
        outcome.reason === DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason
          ? 'Use the current recording owner or recovery record before retrying cleanup.'
          : 'Keep the recovery record and retry cleanup through the exact runtime owner.',
    },
    cause,
  );
}
