import type { ReasonTable } from '@agent-device/kernel/errors';
import type { GestureReferenceFrame, ScrollDirection } from './scroll-gesture.ts';
import type { RecordingAppIdentity } from './recording.ts';
import type { StopObservation } from './recording-stop-observation.ts';
import type { NativePathDisposition } from './recording-native-path.ts';
import type { RecordingExportQuality } from './recording-export-quality.ts';
import type { RecordingScope } from './recording-scope.ts';
import type { CleanupOutcome, LiveResourceHandle, ReattachOutcome } from './durable-resource.ts';
import type { DurableResourceEnvelope } from './durable-resource-envelope.ts';
import type { PendingTransferGuard } from './async-lifecycle.ts';
import type { ResourceOwnershipFence } from './platform-runtime.ts';

export const SCREEN_RECORDING_RESOURCE_KIND = 'screen-recording' as const;

// Why a stopped recording does not yield a video the caller can watch.
export const SCREEN_RECORDING_OUTPUT_REASONS = {
  // The recording's file is not a playable video, which only a recorder still finalizing it can undo.
  unplayable: { reason: 'recording-output-unplayable' },
} as const satisfies ReasonTable<'record'>;

type RecordingTelemetryBase = Readonly<{
  tMs: number;
  x: number;
  y: number;
  referenceWidth?: number;
  referenceHeight?: number;
}>;

type RecordingTelemetryTravel = RecordingTelemetryBase &
  Readonly<{
    x2: number;
    y2: number;
    durationMs: number;
  }>;

export type RecordingMarker = Readonly<{
  tMs: number;
  label: string;
}>;

/** Neutral touch-overlay event data retained by a live screen-recording handle. */
export type RecordingGestureEvent =
  | (RecordingTelemetryBase &
      Readonly<{
        kind: 'tap' | 'longpress';
        durationMs?: number;
      }>)
  | (RecordingTelemetryTravel & Readonly<{ kind: 'swipe' }>)
  | (RecordingTelemetryTravel &
      Readonly<{
        kind: 'scroll';
        contentDirection: ScrollDirection;
        amount?: number;
        pixels?: number;
      }>)
  | (RecordingTelemetryTravel & Readonly<{ kind: 'back-swipe'; edge: 'left' | 'right' }>)
  | (RecordingTelemetryBase &
      Readonly<{
        kind: 'pinch';
        scale: number;
        durationMs: number;
      }>);

export type ScreenRecordingChunk = Readonly<{
  index: number;
  path: string;
  clientOutPath?: string;
}>;

/**
 * All mutable recording state stays behind the live handle; the daemon session holds only that
 * handle plus its durable envelope.
 */
export type ScreenRecordingLiveSnapshot = Readonly<{
  backend: string;
  outPath: string;
  clientOutPath?: string;
  startedAt: number;
  scope: RecordingScope;
  showTouches: boolean;
  recordOnlySession: boolean;
  activeSessionApp?: RecordingAppIdentity;
  exportQuality?: RecordingExportQuality;
  /**
   * The caller's `--fps`: the capture rate where the recorder takes one. The touch overlay renders
   * at most this many frames a second, and never more than 30.
   */
  fps?: number;
  gestureEvents: readonly RecordingGestureEvent[];
  markers?: readonly RecordingMarker[];
  touchReferenceFrame?: GestureReferenceFrame;
  gestureClockOriginAtMs?: number;
  gestureClockOriginUptimeMs?: number;
  runnerStartedAtUptimeMs?: number;
  runnerSessionId?: string;
  invalidatedReason?: string;
  /**
   * Set when `record stop --hide-touches` asked for this export without the touch overlay.
   * `showTouches` stays what `record start` asked for, because recovery matches a completion on it.
   */
  overlaySkipped?: true;
  /**
   * Why the runner records a physical iOS device whose USB screen capture ended before its first
   * frame. Absent when the first recorder chosen records.
   */
  recorderFallbackReason?: string;
}>;

/** Final metadata needed to render the unchanged public recording-stop response. */
export type ScreenRecordingCompletion = Readonly<{
  backend: string;
  /**
   * Why the runner records a physical iOS device whose USB screen capture ended before its first
   * frame. Absent when the first recorder chosen records.
   */
  recorderFallbackReason?: string;
  outPath: string;
  clientOutPath?: string;
  startedAt: number;
  completedAt: number;
  /**
   * Duration the finished video timelines actually cover, when the backend can measure them. A
   * backend that encodes only on screen changes can capture less video than the `startedAt` to
   * `completedAt` window reports as the recording duration; a chunked recording sums its chunk
   * timelines, which excludes whatever a chunk handover cost.
   */
  capturedDurationMs?: number;
  /**
   * What the backend observed about its recorder when it was asked to stop (ADR 0024 2.2). The
   * public response serves only its `recorder` word; the reason stays here, beside the export it
   * explains, where recovery and diagnostics read it.
   */
  stopObservation?: StopObservation;
  /**
   * What became of the recorder's own artifact path (ADR 0024 2.3). Recorded at commit, and the
   * manifest keeps its native path and recorder identity until this reaches `retired`.
   */
  nativePathDisposition?: NativePathDisposition;
  scope: RecordingScope;
  showTouches: boolean;
  recordOnlySession: boolean;
  activeSessionApp?: RecordingAppIdentity;
  telemetryPath?: string;
  warning?: string;
  overlayWarning?: string;
  chunks?: readonly ScreenRecordingChunk[];
}>;

export type ScreenRecordingLiveHandle = LiveResourceHandle<ScreenRecordingCompletion> &
  Readonly<{
    inspect(): ScreenRecordingLiveSnapshot;
    appendGestureEvents(events: readonly RecordingGestureEvent[]): void;
    appendMarker(marker: RecordingMarker): void;
    setTouchReferenceFrame(frame: GestureReferenceFrame | undefined): void;
    setRunnerSessionId(sessionId: string): void;
    invalidate(reason: string): void;
    skipOverlay(): void;
  }>;

export type ScreenRecordingStartInput = Readonly<{
  sessionId: string;
  requestId?: string;
  outputPath: string;
  clientOutputPath?: string;
  scope: RecordingScope;
  showTouches: boolean;
  hideTouchesRequested: boolean;
  recordOnlySession: boolean;
  activeSessionApp?: RecordingAppIdentity;
  exportQuality?: RecordingExportQuality;
  fps?: number;
  fence: ResourceOwnershipFence;
}>;

export type ScreenRecordingStartResult = Readonly<{
  pendingHandle: PendingTransferGuard<ScreenRecordingLiveHandle>;
  envelope: DurableResourceEnvelope<typeof SCREEN_RECORDING_RESOURCE_KIND>;
}>;

export type ScreenRecordingReattachInput = Readonly<{
  envelope: DurableResourceEnvelope<typeof SCREEN_RECORDING_RESOURCE_KIND>;
}>;

export type ScreenRecordingRuntimeOperations = Readonly<{
  screenRecordingStart(input: ScreenRecordingStartInput): Promise<ScreenRecordingStartResult>;
  screenRecordingReattach(
    input: ScreenRecordingReattachInput,
  ): Promise<ReattachOutcome<ScreenRecordingLiveHandle, ScreenRecordingCompletion>>;
  screenRecordingCleanup(input: ScreenRecordingReattachInput): Promise<CleanupOutcome>;
}>;
