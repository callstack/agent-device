import type { DaemonArtifact, DaemonResponse } from '@agent-device/kernel/contracts';
import path from 'node:path';
import type { DurableResourceEnvelope } from '@agent-device/contracts/durable-resource-envelope';
import type { RecordingCommandResult } from '@agent-device/contracts/recording';
import type { ResourceEndedCause } from '@agent-device/contracts/durable-resource';
import type {
  ScreenRecordingCompletion,
  ScreenRecordingLiveSnapshot,
} from '@agent-device/contracts/screen-recording-runtime';
import type { RuntimeOperationUnavailability } from '@agent-device/contracts/platform-runtime';
import { deriveRecordingTelemetryPath } from '@agent-device/capture-kit/recording-telemetry';

export const UNLEASED_CAPTURE = 'unleased';

/** Null identifies an unleased producer. Undefined means that ownership is unknown. */
export function recordingOutputLeaseVerifier(
  metadata: DurableResourceEnvelope['metadata'],
): string | null | undefined {
  const owner = metadata?.remoteCaptureLease;
  if (owner === UNLEASED_CAPTURE) return null;
  if (typeof owner === 'string' && /^[a-f0-9]{64}$/.test(owner)) return owner;
  return undefined;
}

export function buildRecordingStartResponse(
  snapshot: ScreenRecordingLiveSnapshot,
  sessionStateDir: string,
  requestedOutPath: string,
  remote = false,
): DaemonResponse {
  return {
    ok: true,
    data: {
      recording: 'started',
      outPath:
        snapshot.clientOutPath ?? (remote ? path.basename(requestedOutPath) : requestedOutPath),
      ...(!remote ? { sessionStateDir } : {}),
      recordingBackend: snapshot.backend,
      ...(snapshot.recorderFallbackReason === undefined
        ? {}
        : { recorderFallbackReason: snapshot.recorderFallbackReason }),
      recordingScope: snapshot.scope,
      recordOnlySession: snapshot.recordOnlySession,
      activeSessionApp: snapshot.activeSessionApp,
      showTouches: snapshot.showTouches,
    } satisfies RecordingCommandResult,
  };
}

export function buildRecordingStartedAction(snapshot: ScreenRecordingLiveSnapshot) {
  return {
    action: 'start',
    ...(snapshot.clientOutPath ? { requestedFileName: path.basename(snapshot.clientOutPath) } : {}),
    showTouches: snapshot.showTouches,
  };
}

export function buildRecordingUnsupportedResponse(
  fact: RuntimeOperationUnavailability,
): DaemonResponse {
  return {
    ok: false,
    error: {
      code: 'UNSUPPORTED_OPERATION',
      message: 'record is not supported on this device',
      hint:
        fact.hint ??
        'Select an Apple, Android, physical HarmonyOS, or web target that supports screen recording.',
      details: { reason: fact.reason },
    },
  };
}

export function buildRecordingStopResponse(
  completion: ScreenRecordingCompletion,
  artifacts = recordingStopArtifacts(completion),
  remote = false,
): DaemonResponse {
  return {
    ok: true,
    data: {
      recording: 'stopped',
      outPath: remote
        ? (artifacts[0]?.localPath ?? path.basename(completion.outPath))
        : completion.outPath,
      telemetryPath: remote
        ? (artifacts.find(({ field }) => field === 'telemetryPath')?.localPath ??
          (completion.telemetryPath ? path.basename(completion.telemetryPath) : undefined))
        : completion.telemetryPath,
      artifacts,
      recordingBackend: completion.backend,
      ...(completion.recorderFallbackReason === undefined
        ? {}
        : { recorderFallbackReason: completion.recorderFallbackReason }),
      recordingScope: completion.scope,
      recordOnlySession: completion.recordOnlySession,
      activeSessionApp: completion.activeSessionApp,
      durationMs: Math.max(0, completion.completedAt - completion.startedAt),
      ...(completion.capturedDurationMs === undefined
        ? {}
        : { capturedDurationMs: completion.capturedDurationMs }),
      // Only the word the recorder observation answers with goes on the wire; its reason stays in the
      // manifest, where recovery and diagnostics read it.
      ...(completion.stopObservation === undefined
        ? {}
        : { recorder: completion.stopObservation.recorder }),
      ...(completion.nativePathDisposition === undefined
        ? {}
        : { nativePathDisposition: completion.nativePathDisposition }),
      showTouches: completion.showTouches,
      warning: completion.warning,
      overlayWarning: completion.overlayWarning,
      chunks: completion.chunks?.map((chunk) => ({
        index: chunk.index,
        path: chunk.clientOutPath ?? (remote ? path.basename(chunk.path) : chunk.path),
      })),
    } satisfies RecordingCommandResult,
  };
}

/** The stop result for a recording that the device's own reboot ended before any export. */
export function buildRecordingEndedStopResponse(cause: ResourceEndedCause): DaemonResponse {
  return {
    ok: true,
    data: {
      recording: 'stopped',
      reason: cause,
      recorder: 'confirmed',
      artifactStatus: 'unavailable',
      artifacts: [],
      warning:
        'The Android device rebooted and ended the recording. No video was exported. Start a new recording if you still need video.',
    } satisfies RecordingCommandResult,
  };
}

/** The files a finished recording hands to its caller: the video, later chunks, and telemetry. */
export function recordingStopArtifacts(completion: ScreenRecordingCompletion): DaemonArtifact[] {
  const artifacts: DaemonArtifact[] = [recordingArtifact(completion)];
  if (completion.chunks && completion.chunks.length > 1) {
    artifacts.push(
      ...completion.chunks.slice(1).map((chunk) => ({
        field: 'chunkPath',
        artifactType: 'screen-recording-chunk' as const,
        path: chunk.path,
        localPath: chunk.clientOutPath,
        fileName: path.basename(chunk.clientOutPath ?? chunk.path),
      })),
    );
  }
  if (completion.telemetryPath) {
    const clientTelemetryPath = completion.clientOutPath
      ? deriveRecordingTelemetryPath(completion.clientOutPath)
      : undefined;
    artifacts.push({
      field: 'telemetryPath',
      artifactType: 'screen-recording-telemetry',
      path: completion.telemetryPath,
      localPath: clientTelemetryPath,
      fileName: path.basename(completion.telemetryPath),
    });
  }
  return artifacts;
}

function recordingArtifact(completion: ScreenRecordingCompletion): DaemonArtifact {
  return {
    field: 'outPath',
    artifactType: 'screen-recording',
    path: completion.outPath,
    localPath: completion.clientOutPath,
    fileName: path.basename(completion.clientOutPath ?? completion.outPath),
  };
}
