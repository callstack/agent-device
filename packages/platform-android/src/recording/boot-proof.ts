import { isConfirmedCleanup, type FinishOutcome } from '@agent-device/contracts/durable-resource';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { ScreenRecordingCompletion } from '@agent-device/contracts/screen-recording-runtime';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { errorMessage } from '@agent-device/kernel/errors';
import type { JsonObject } from '@agent-device/contracts/client';
import { journalsRecordingVideo } from '@agent-device/capture-kit/recording-stop-sequence';
import { cleanupVerifiedAndroidEvidence } from './cleanup.ts';
import { decodeNativeManifest, type NativeManifest } from './manifest.ts';
import { observeRecordedRecorders } from './recorder-status.ts';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;

/**
 * What the device proves about one recording after a boot. `markerRead` says the marker was read
 * between two probes of the same later boot, so that read is the device's current answer and
 * supersedes any earlier one; `evidence` is this recording's own marker from it, absent when the
 * marker there is missing or another recording's. `ended` holds once that boot differs from the boot
 * the recorder ran on and no recorder the marker names is alive.
 */
export type BootProof = Readonly<{
  ended: boolean;
  markerRead: boolean;
  evidence?: NativeManifest;
}>;

const UNPROVEN: BootProof = Object.freeze({ ended: false, markerRead: false });

/**
 * Whether a later boot ended this recording's recorder (ADR 0040). The proof is the kernel boot id:
 * the device must answer for a completed boot whose id differs from `recorderBootId`. A plain reboot
 * keeps the marker on `/sdcard`, so the marker is read, never required gone. `owns` decides which
 * marker is this recording's; another recording's marker is never returned or touched.
 *
 * Every read is read-only and follows `signal`: a canceled signal throws its own reason after each
 * read, also when the transport turned the abort into an ordinary answer.
 */
export async function proveRecorderEndedByBoot(
  params: Readonly<{
    transport: Transport;
    manifestPath: string;
    recorderBootId: string | undefined;
    owns(marker: NativeManifest): boolean;
    signal?: AbortSignal;
  }>,
): Promise<BootProof> {
  const { transport, signal } = params;
  signal?.throwIfAborted();
  if (params.recorderBootId === undefined) return UNPROVEN;
  const before = await transport.observeBootTimeMs(signal);
  signal?.throwIfAborted();
  if (!before.observed || before.bootId === params.recorderBootId) return UNPROVEN;
  const read = await transport.readManifest(params.manifestPath, signal);
  signal?.throwIfAborted();
  if (read.status === 'unavailable') return UNPROVEN;
  const after = await transport.observeBootTimeMs(signal);
  signal?.throwIfAborted();
  if (!after.observed || after.bootId !== before.bootId) return UNPROVEN;
  const marker = read.status === 'read' ? decodeNativeManifest(read.contents) : undefined;
  if (!marker || !params.owns(marker)) return { ended: true, markerRead: true };
  const recorders = await observeRecordedRecorders(transport, marker.chunks, signal).catch(
    () => undefined,
  );
  signal?.throwIfAborted();
  return {
    ended:
      recorders?.every(({ state }) => state !== 'owned-alive' && state !== 'uncertain') === true,
    markerRead: true,
    evidence: marker,
  };
}

/**
 * The one rule for discarding a recording as ended by a boot (ADR 0024 2.5): its record journals no
 * collected or exported video, and `manifest` names a single chunk, with no pending recorder, whose
 * file the device proved holds no video (`lostRemotePath`). Every path that would assign the
 * `boot-ended` cause or delete on its strength asks this first; anything short of it keeps the
 * evidence. A later boot that leaves no marker of the recording gives no manifest to ask, so it never
 * names the cause: the record is missing without one.
 */
export function provesNoVideoLeft(
  params: Readonly<{
    learned: JsonObject | undefined;
    manifest: NativeManifest;
    lostRemotePath: string | undefined;
  }>,
): boolean {
  const { manifest, lostRemotePath } = params;
  return (
    !journalsRecordingVideo(params.learned) &&
    lostRemotePath !== undefined &&
    manifest.pendingRemotePath === undefined &&
    manifest.chunks.length === 1 &&
    manifest.chunks[0]?.remotePath === lostRemotePath
  );
}

function sameAndroidRecording(marker: NativeManifest, evidence: NativeManifest): boolean {
  return (
    marker.fenceToken === evidence.fenceToken &&
    marker.fenceGeneration === evidence.fenceGeneration &&
    marker.sessionId === evidence.sessionId &&
    marker.deviceId === evidence.deviceId
  );
}

/**
 * Answers a finish that failed with the device's proof that its only chunk holds no video
 * (`lostRemotePath`). When {@link provesNoVideoLeft} holds for the recording and for its marker, and
 * a later boot ended the recorder, the exact-owner cleanup discards what the marker names and the
 * finish ends as `boot-ended`. Otherwise, or when the cleanup cannot be confirmed, the original
 * failure is thrown and every piece of evidence stays for the retry. A canceled `signal` throws its
 * reason before any cleanup begins.
 */
export async function endFinishByBootOrThrow(
  failure: unknown,
  params: Readonly<{
    transport: Transport;
    evidence: NativeManifest;
    manifestPath: string;
    recorderBootId?: string;
    learned: JsonObject | undefined;
    lostRemotePath: string | undefined;
    signal?: AbortSignal;
  }>,
): Promise<Extract<FinishOutcome<ScreenRecordingCompletion>, { status: 'ended' }>> {
  const { transport, manifestPath, signal, learned, lostRemotePath } = params;
  if (!provesNoVideoLeft({ learned, manifest: params.evidence, lostRemotePath })) throw failure;
  let proof: BootProof;
  try {
    proof = await proveRecorderEndedByBoot({
      transport,
      manifestPath,
      recorderBootId: params.recorderBootId,
      owns: (marker) => sameAndroidRecording(marker, params.evidence),
      signal,
    });
  } catch (error) {
    signal?.throwIfAborted();
    emitDiagnostic({
      level: 'warn',
      phase: 'android_recording_boot_proof_failed',
      data: { error: errorMessage(error) },
    });
    throw failure;
  }
  // The marker read on the proven boot is the only evidence the loss is this recording's: without
  // it, or when it fails the discard rule, the original failure stands.
  if (
    !proof.ended ||
    !proof.evidence ||
    !provesNoVideoLeft({ learned, manifest: proof.evidence, lostRemotePath })
  )
    throw failure;
  signal?.throwIfAborted();
  const cleanup = await cleanupVerifiedAndroidEvidence(transport, proof.evidence, manifestPath);
  if (!isConfirmedCleanup(cleanup)) {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_recording_boot_ended_cleanup_pending',
      data: { cleanup },
    });
    throw failure;
  }
  return { status: 'ended', cause: 'boot-ended', cleanup };
}
