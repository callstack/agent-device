import type {
  DurableCaptureProgress,
  FinishOutcome,
} from '@agent-device/contracts/durable-resource';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type {
  ScreenRecordingChunk,
  ScreenRecordingCompletion,
  ScreenRecordingLiveSnapshot,
} from '@agent-device/contracts/screen-recording-runtime';
import type { ScreenRecordingFinalization } from '@agent-device/contracts/recording-stop-progress';
import {
  readStopCheckpoints,
  stopAndExportScreenRecording,
} from '@agent-device/capture-kit/recording-stop-sequence';
import type { JsonObject } from '@agent-device/contracts/client';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { DURABLE_RESOURCE_REASONS, errorMessage } from '@agent-device/kernel/errors';
import { measureCapturedWindow } from './captured-window.ts';
import { chunkPathAt } from '@agent-device/capture-kit/recording-output-path';
import {
  AndroidRecordingArtifactLost,
  cleanupChunks,
  nativeChunksDisposition,
  pullChunks,
  stopOwnedChunks,
  waitForStableArtifacts,
} from './chunks.ts';
import { createCompletedNativeManifest, type NativeManifest } from './manifest.ts';
import { isNativeRecordingPath } from './manifest-validation.ts';
import { persistNativeManifest } from './manifest-store.ts';
import { endFinishByBootOrThrow } from './boot-proof.ts';

const TARGET_LABEL = 'Android recording';
const PLATFORM_LIMIT_WARNING =
  'Android adb screenrecord stopped before record stop, likely after reaching the 180s platform ' +
  'limit. The MP4 may be truncated; final interactions after the limit are not in the video.';
const CHUNKED_WARNING =
  'Android adb screenrecord is capped at 180s, so this recording was split into multiple MP4 chunks.';
const CHUNKED_OVERLAY_WARNING =
  'touch overlay burn-in is skipped for chunked Android recordings; returning raw chunks plus ' +
  'gesture telemetry';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;

/**
 * One `record stop` for `adb screenrecord`, committed between its steps (ADR 0024 2.3).
 *
 * The device's chunks are pulled to collected siblings, checked there, and only then copied onto the
 * caller's paths. A stop that dies partway therefore leaves the caller's video absent and the collected
 * set present, and the next attempt resumes from that set instead of signalling a recorder that already
 * stopped and pulling a device file that may have moved.
 */
export async function finalizeAndroidRecording(
  params: Readonly<{
    host: PlatformRuntimeHost;
    transport: Transport;
    evidence: NativeManifest;
    manifestPath: string;
    recording: ScreenRecordingLiveSnapshot;
    /** Host instant the recorder was launched, which is where a clip's timeline begins. */
    startedAtMs: number;
    progress?: DurableCaptureProgress;
    reachedLimit?: boolean;
    /**
     * Whether a rotation retired the active chunk's recorder itself and withdrew before replacing
     * it. That retirement explains an already-gone active recorder, so its absence is not the
     * platform's 180 s limit truncating a recording that was still running.
     */
    activeRecorderRetired?: boolean;
    /**
     * The boot the recorder ran on, which a later boot is told apart from. A record written before
     * it was kept has none, and no boot can settle it.
     */
    recorderBootId?: string;
    /** Cancels only the reboot proof, never the export. */
    signal?: AbortSignal;
  }>,
): Promise<FinishOutcome<ScreenRecordingCompletion>> {
  // Read before this attempt journals anything of its own: a set an earlier attempt collected, or
  // an export it finished, is a video, and the discard rule refuses it.
  const learned = params.progress?.learned;
  try {
    return await stopAndExportAndroidRecording(params);
  } catch (error) {
    // A reboot kills the recorder before its file holds video, so no retry can export it. Only the
    // device's typed proof of that loss reaches the shared discard rule; every other failure stands.
    if (!(error instanceof AndroidRecordingArtifactLost)) throw error;
    const ended = await endFinishByBootOrThrow(error, {
      ...params,
      learned,
      lostRemotePath: error.remotePath,
    });
    const { hostPath } = error;
    // The failed pulls wrote this copy; no other host file is this collection's to remove.
    if (hostPath !== undefined)
      await params.host.screenRecording.outputs.remove(hostPath).catch((removeError) =>
        emitDiagnostic({
          level: 'warn',
          phase: 'android_recording_boot_ended_partial_retained',
          data: { path: hostPath, error: errorMessage(removeError) },
        }),
      );
    return ended;
  }
}

async function stopAndExportAndroidRecording(
  params: Parameters<typeof finalizeAndroidRecording>[0],
): Promise<FinishOutcome<ScreenRecordingCompletion>> {
  const { host, transport, evidence, recording, startedAtMs, progress } = params;
  let reachedLimit = params.reachedLimit === true;
  const outcome = await stopAndExportScreenRecording({
    snapshot: recording,
    progress,
    steps: {
      stop: async () => {
        // `stopOwnedChunks` either observed each recorder gone or threw, and an artifact that stopped
        // growing is the evidence the recorder stopped writing (ADR 0024 2.2). The platform limit is
        // disclosed here rather than at the export because it is a fact about the recorder, and the
        // journal is what keeps it attached to a stop that has to be driven again.
        const activeRecorderAlreadyGone = await stopOwnedChunks(transport, evidence.chunks);
        reachedLimit =
          (activeRecorderAlreadyGone && params.activeRecorderRetired !== true) || reachedLimit;
        await waitForStableArtifacts(transport, evidence.chunks);
        return {
          observation: { recorder: 'confirmed' },
          ...(reachedLimit ? { warning: PLATFORM_LIMIT_WARNING } : {}),
        };
      },
      // Each chunk is pulled until its host copy plays, which is the playability check for the pulled
      // set; the finalizer checks the export once more because that is the file the caller is served.
      collect: async (collectedPath) => {
        await pullChunks(transport, evidence.chunks, collectedPath, (hostPath) =>
          host.screenRecording.finalize.sniff({ outputPath: hostPath }),
        );
        // The set's size is a host fact a stop with no marker left needs to finish it, and the
        // device paths are what lets that stop verify the chunks are gone.
        progress?.record({
          [COLLECTED_CHUNKS_KEY]: evidence.chunks.length,
          [COLLECTED_REMOTE_PATHS_KEY]: evidence.chunks.map((chunk) => chunk.remotePath),
        });
      },
      finalize: ({ collectedPath, exportPath, stoppedAtMs }) =>
        exportCollectedChunks({
          host,
          chunkCount: evidence.chunks.length,
          recording,
          startedAtMs,
          stoppedAtMs,
          collectedPath,
          exportPath,
        }),
      discard: (collectedPath) =>
        discardCollectedChunks(host, collectedPath, evidence.chunks.length),
    },
  });
  return await recordCompletionAndDisposeChunks(params, outcome);
}

const COLLECTED_CHUNKS_KEY = 'androidCollectedChunks';
const COLLECTED_REMOTE_PATHS_KEY = 'androidCollectedRemotePaths';

/**
 * How many chunks the journaled stop collected or exported, when its record holds that fact: the
 * collect step journals it, and a finished export names its chunks. An older journal holds neither.
 */
export function journaledChunkCount(learned: JsonObject | undefined): number | undefined {
  const { finalization } = readStopCheckpoints(learned);
  if (finalization) return finalization.chunks?.length ?? 1;
  const count = learned?.[COLLECTED_CHUNKS_KEY];
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

/**
 * Finishes a recording from its record's journal alone, when the device no longer holds its marker
 * (ADR 0024 2.5). The journaled collected set or export is the video on the host, so it is finalized
 * or replayed exactly as the stop that journaled it would have, even with the device offline. With
 * no native evidence nothing on the device is removed, so the finish completes only once the device
 * answers that every journaled chunk is gone; until then it stays pending.
 */
export async function finishFromJournal(
  params: Readonly<{
    host: PlatformRuntimeHost;
    transport: Transport;
    recording: ScreenRecordingLiveSnapshot;
    startedAtMs: number;
    chunkCount: number;
    progress?: DurableCaptureProgress;
    /** Cancels only the read-only device probes, never the export. */
    signal?: AbortSignal;
  }>,
): Promise<FinishOutcome<ScreenRecordingCompletion>> {
  const { host, recording, chunkCount } = params;
  const remotePaths = params.progress?.learned?.[COLLECTED_REMOTE_PATHS_KEY];
  const unjournaled = async (): Promise<never> => {
    throw new Error('Android recording journal holds no collected set to finish from');
  };
  const outcome = await stopAndExportScreenRecording({
    snapshot: recording,
    progress: params.progress,
    steps: {
      stop: unjournaled,
      collect: unjournaled,
      finalize: ({ collectedPath, exportPath, stoppedAtMs }) =>
        exportCollectedChunks({
          host,
          chunkCount,
          recording,
          startedAtMs: params.startedAtMs,
          stoppedAtMs,
          collectedPath,
          exportPath,
        }),
      discard: (collectedPath) => discardCollectedChunks(host, collectedPath, chunkCount),
    },
  });
  if (
    !Array.isArray(remotePaths) ||
    remotePaths.length !== chunkCount ||
    !remotePaths.every(isNativeRecordingPath)
  ) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
      message:
        'The Android recording was exported, but its journal names no device files to verify.',
    };
  }
  for (const remotePath of remotePaths) {
    const exists = await params.transport
      .exists(remotePath, params.signal)
      .catch(() => 'uncertain' as const);
    if (exists === false) continue;
    // Without the marker nothing proves whose a listed file is now, so this stop removes nothing and
    // no retry of it can settle the file: only its removal by hand can.
    return exists === true
      ? {
          status: 'cleanup-pending',
          reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
          message:
            `The Android recording was exported, but the device still holds ${remotePath}, and ` +
            "without its marker nothing proves the file is this recording's. Remove it yourself, " +
            'then run record stop again.',
        }
      : {
          status: 'cleanup-pending',
          reason: DURABLE_RESOURCE_REASONS.ownerUnavailable.reason,
          message: `The Android recording was exported, but the device did not answer for ${remotePath}.`,
        };
  }
  return {
    status: 'completed',
    result: { ...outcome, nativePathDisposition: 'retired' },
    cleanup: { status: 'already-missing' },
  };
}

/** Copies the collected set onto the caller's paths and finalizes the export, never the pulled set. */
async function exportCollectedChunks(
  params: Readonly<{
    host: PlatformRuntimeHost;
    chunkCount: number;
    recording: ScreenRecordingLiveSnapshot;
    startedAtMs: number;
    stoppedAtMs: number;
    collectedPath: string;
    exportPath: string;
  }>,
): Promise<ScreenRecordingFinalization> {
  const { host, chunkCount, recording, collectedPath, exportPath } = params;
  const files = chunkFilePairs({
    collectedPath,
    exportPath,
    exportClientPath: recording.clientOutPath,
    count: chunkCount,
  });
  const chunked = files.length > 1;
  let finalization: Awaited<
    ReturnType<PlatformRuntimeHost['screenRecording']['finalize']['complete']>
  >;
  try {
    await copyCollectedChunksToExport(host, files);
    finalization = await host.screenRecording.finalize.complete({
      outputPath: exportPath,
      showTouches: chunked ? false : recording.showTouches,
      gestureEvents: recording.gestureEvents,
      exportQuality: recording.exportQuality ?? 'medium',
      ...(recording.fps === undefined ? {} : { fps: recording.fps }),
      targetLabel: TARGET_LABEL,
    });
  } catch (error) {
    // The caller's paths only ever hold bytes the finalizer accepted. The collected set stays for the retry.
    for (const { served } of files) await host.screenRecording.outputs.remove(served.path);
    throw error;
  }
  // The length is measured on the pulled set because those are the bytes the recorder wrote; the
  // export is a copy of them, and a copy cannot tell the caller anything the original did not.
  const captured = measureCapturedWindow({
    chunkPaths: files.map(({ collected }) => collected.path),
    startedAtMs: params.startedAtMs,
    stoppedAtMs: params.stoppedAtMs,
  });
  return finalizationFromExport({ finalization, captured, recording, chunked, files });
}

async function copyCollectedChunksToExport(
  host: PlatformRuntimeHost,
  files: readonly Readonly<{ collected: ScreenRecordingChunk; served: ScreenRecordingChunk }>[],
): Promise<void> {
  for (const { collected, served } of files) {
    await host.screenRecording.outputs.copy({ from: collected.path, to: served.path });
  }
}

/**
 * The collected set has served its purpose once its finalization is journaled; keeping it would leave a
 * second copy of the video behind with nothing left to read it. A refused removal is not a failure the
 * caller can act on, because their video already exists.
 */
async function discardCollectedChunks(
  host: PlatformRuntimeHost,
  collectedPath: string,
  count: number,
): Promise<void> {
  for (let index = 1; index <= count; index += 1) {
    await host.screenRecording.outputs.remove(chunkPathAt(collectedPath, index));
  }
}

function finalizationFromExport(
  params: Readonly<{
    finalization: Awaited<
      ReturnType<PlatformRuntimeHost['screenRecording']['finalize']['complete']>
    >;
    captured: Readonly<{ capturedDurationMs?: number; idleTailWarning?: string }>;
    recording: ScreenRecordingLiveSnapshot;
    chunked: boolean;
    files: readonly Readonly<{ collected: ScreenRecordingChunk; served: ScreenRecordingChunk }>[];
  }>,
): ScreenRecordingFinalization {
  const { finalization, captured, recording, chunked, files } = params;
  const warnings = [
    finalization.warning,
    ...(chunked ? [CHUNKED_WARNING] : []),
    captured.idleTailWarning,
  ].filter((warning): warning is string => warning !== undefined && warning.length > 0);
  return {
    ...(finalization.telemetryPath === undefined
      ? {}
      : { telemetryPath: finalization.telemetryPath }),
    ...(warnings.length === 0 ? {} : { warning: warnings.join(' ') }),
    ...(chunked && recording.showTouches && recording.gestureEvents.length > 0
      ? { overlayWarning: CHUNKED_OVERLAY_WARNING }
      : {}),
    ...(captured.capturedDurationMs === undefined
      ? {}
      : { capturedDurationMs: captured.capturedDurationMs }),
    ...(chunked ? { chunks: files.map((file) => file.served) } : {}),
    // The recorders are gone and the chunks still sit on the device: owed a removal, safe to do.
    nativePathDisposition: 'retirable',
  };
}

/**
 * Publishes the completion the export earned, then disposes the device's chunks and answers with what
 * the device actually shows afterwards (ADR 0024 2.3).
 *
 * The marker is written before disposal on purpose: a crash after it must not lose a completion the
 * export already earned. Its disposition is true of the moment it was written, and every reader — this
 * one included — re-reads that one field from the device rather than replaying it.
 */
async function recordCompletionAndDisposeChunks(
  params: Readonly<{
    host: PlatformRuntimeHost;
    transport: Transport;
    evidence: NativeManifest;
    manifestPath: string;
  }>,
  result: ScreenRecordingCompletion,
): Promise<FinishOutcome<ScreenRecordingCompletion>> {
  const { transport, evidence, manifestPath } = params;
  await persistNativeManifest(
    transport,
    manifestPath,
    createCompletedNativeManifest(evidence, result),
  );
  // Disposal is over once the device stops showing the chunks. A removal the device refused, or one it
  // reported but did not perform, stays owed instead of failing the export, and the next stop replays
  // the journaled export and removes them again.
  try {
    await cleanupChunks(transport, evidence.chunks);
  } catch (error) {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.transportFailed.reason,
      message: `The Android recording was exported, but removing its chunks failed: ${errorMessage(error)}`,
    };
  }
  if ((await nativeChunksDisposition(transport, evidence.chunks)) !== 'retired') {
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
      message: 'The Android recording was exported, but the device still shows its chunks.',
    };
  }
  return {
    status: 'completed',
    result: { ...result, nativePathDisposition: 'retired' },
    cleanup: { status: 'cleaned' },
  };
}

/** The files one recording is made of, on both sides of the copy, named by the one chunk rule. */
function chunkFilePairs(
  params: Readonly<{
    collectedPath: string;
    exportPath: string;
    exportClientPath: string | undefined;
    count: number;
  }>,
): readonly Readonly<{ collected: ScreenRecordingChunk; served: ScreenRecordingChunk }>[] {
  return Object.freeze(
    Array.from({ length: params.count }, (_, offset) => ({
      collected: Object.freeze({
        index: offset + 1,
        path: chunkPathAt(params.collectedPath, offset + 1),
      }),
      served: Object.freeze({
        index: offset + 1,
        path: chunkPathAt(params.exportPath, offset + 1),
        ...(params.exportClientPath === undefined
          ? {}
          : { clientOutPath: chunkPathAt(params.exportClientPath, offset + 1) }),
      }),
    })),
  );
}
