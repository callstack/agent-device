import { DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import {
  type CleanupOutcome,
  type ResourceUnreattachableReason,
  isConfirmedCleanup,
} from '@agent-device/contracts/durable-resource';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type {
  ScreenRecordingLiveHandle,
  ScreenRecordingRuntimeOperations,
  ScreenRecordingStartInput,
} from '@agent-device/contracts/screen-recording-runtime';
import { provesAndroidScreenRecordTermination } from '@agent-device/contracts/screen-recording-runtime-host';
import { createScreenRecordingLiveHandle } from '@agent-device/capture-kit';
import {
  androidScreenRecordingDescriptorCodec,
  decodeNativeManifest,
  nativeManifestMatchesDescriptor,
  nativeManifestMatchesEnvelope,
  type AndroidRecordingDescriptor,
  type NativeManifest,
} from './manifest.ts';
import { cleanupVerifiedAndroidEvidence } from './cleanup.ts';
import { lostOnlyChunk, nativeChunksDisposition } from './chunks.ts';
import type { NativePathDisposition } from '@agent-device/contracts/recording-native-path';
import { snapshot } from './live-snapshot.ts';
import { finalizeAndroidRecording, finishFromJournal, journaledChunkCount } from './finalize.ts';
import { proveRecorderEndedByBoot, provesNoVideoLeft, type BootProof } from './boot-proof.ts';
import { journalsRecordingVideo } from '@agent-device/capture-kit/recording-stop-sequence';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;
type Envelope = Parameters<
  ScreenRecordingRuntimeOperations['screenRecordingCleanup']
>[0]['envelope'];

type DescriptorEvidenceParams = {
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  envelope: Envelope;
  descriptor: AndroidRecordingDescriptor;
  signal?: AbortSignal;
};

/** Whether a marker names the recording this record describes: one evidence-match rule. */
function markerMatchesRecord(marker: NativeManifest, params: DescriptorEvidenceParams): boolean {
  return (
    nativeManifestMatchesEnvelope(marker, params.device, params.envelope) &&
    nativeManifestMatchesDescriptor(marker, params.descriptor)
  );
}

/** The boot proof for the recording a durable record describes (ADR 0040). */
async function proveRecordEndedByBoot(params: DescriptorEvidenceParams): Promise<BootProof> {
  return await proveRecorderEndedByBoot({
    transport: params.transport,
    manifestPath: params.descriptor.manifestPath,
    recorderBootId: params.descriptor.recorderBootId,
    owns: (marker) => markerMatchesRecord(marker, params),
    signal: params.signal,
  });
}

async function readMatchingEvidence(
  params: DescriptorEvidenceParams,
): Promise<
  | Readonly<{ status: 'matched'; evidence: NativeManifest }>
  | Readonly<{ status: 'transport-unavailable' }>
  | Readonly<{ status: 'unmatched' }>
> {
  const { transport, descriptor, signal } = params;
  signal?.throwIfAborted();
  if (descriptor.transportMode !== transport.mode) return { status: 'transport-unavailable' };
  const nativeRead = await transport.readManifest(descriptor.manifestPath, signal);
  signal?.throwIfAborted();
  if (nativeRead.status === 'unavailable') return { status: 'transport-unavailable' };
  const evidence =
    nativeRead.status === 'read' ? decodeNativeManifest(nativeRead.contents) : undefined;
  return evidence && markerMatchesRecord(evidence, params)
    ? { status: 'matched', evidence }
    : { status: 'unmatched' };
}

export async function readLiveEvidence(params: {
  transport: Transport;
  deviceId: string;
  sessionId: string;
  fence: ScreenRecordingStartInput['fence'];
  manifestPath: string;
}): Promise<NativeManifest | undefined> {
  const nativeRead = await params.transport.readManifest(params.manifestPath);
  if (nativeRead.status !== 'read') return undefined;
  const evidence = decodeNativeManifest(nativeRead.contents);
  return evidence && liveEvidenceMatches(evidence, params) ? evidence : undefined;
}

function liveEvidenceMatches(
  evidence: NativeManifest,
  expected: Omit<Parameters<typeof readLiveEvidence>[0], 'transport' | 'manifestPath'>,
): boolean {
  return (
    evidence.deviceId === expected.deviceId &&
    evidence.sessionId === expected.sessionId &&
    evidence.fenceToken === expected.fence.token &&
    evidence.fenceGeneration === expected.fence.generation
  );
}

/**
 * What recovery may do with an Android recording whose live handle this daemon no longer holds. Every
 * recovery lane (daemon start, claim, a recovered `record stop`) takes this one decision, from facts
 * read in a fixed order: whether the device answers, this recording's own marker, the record's
 * journaled host video, then the boot.
 *
 * - `unreachable`: the device could not be read and the record journals no host video.
 * - `evidence`: this recording's own marker. `endedByBoot` says a later boot ended its recorder; it is
 *   read only when the lane needs it.
 * - `journal`: the record journals a collected set or an export on the host, and no usable marker of
 *   this recording is left (none, another recording's, or an unreadable one). The host video is
 *   finished before anything else, and nothing on the device is published or removed.
 * - `gone`: a later boot left no marker and nothing journaled. Nothing proves a chunk was lost, so the
 *   recording is missing without a cause.
 * - `fenced`: nothing proves what became of the recording.
 */
type RecordingRecoveryDecision =
  | Readonly<{ kind: 'unreachable' }>
  | Readonly<{ kind: 'evidence'; evidence: NativeManifest; endedByBoot: boolean }>
  | Readonly<{ kind: 'journal' }>
  | Readonly<{ kind: 'gone' }>
  | Readonly<{ kind: 'fenced' }>;

async function decideRecordingRecovery(
  params: DescriptorEvidenceParams,
  /** Cleanup needs the boot even for a matching marker; reattach leaves it to the handle. */
  lane: 'reattach' | 'cleanup',
): Promise<RecordingRecoveryDecision> {
  const journaled = journalsRecordingVideo(params.envelope.metadata);
  const first = await readMatchingEvidence(params);
  if (first.status === 'transport-unavailable')
    return journaled ? { kind: 'journal' } : { kind: 'unreachable' };
  if (first.status === 'matched' && lane === 'reattach')
    return { kind: 'evidence', evidence: first.evidence, endedByBoot: false };
  const proof = await proveRecordEndedByBoot(params);
  // A marker the proof read on the proven boot is the device's current answer, so it supersedes the
  // first read: a marker replaced since then is another recording's, and is never this one's
  // evidence. That read is also what finds a marker storage only exposed once the boot unlocked it.
  const evidence = proof.markerRead
    ? proof.evidence
    : first.status === 'matched'
      ? first.evidence
      : undefined;
  if (evidence) return { kind: 'evidence', evidence, endedByBoot: proof.ended };
  if (journaled) return { kind: 'journal' };
  return proof.ended ? { kind: 'gone' } : { kind: 'fenced' };
}

function recoveryParams(params: {
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  envelope: Envelope;
  signal?: AbortSignal;
}): DescriptorEvidenceParams | undefined {
  const parsed = androidScreenRecordingDescriptorCodec.decode(params.envelope.descriptor.body);
  return parsed.status === 'decoded' ? { ...params, descriptor: parsed.descriptor } : undefined;
}

export async function reattachAndroidRecording(params: {
  host: PlatformRuntimeHost;
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingReattach']>[0];
  signal?: AbortSignal;
}) {
  const { host, transport, device, input } = params;
  const record = recoveryParams({
    transport,
    device,
    envelope: input.envelope,
    signal: params.signal,
  });
  if (!record) return unreattachable(DURABLE_RESOURCE_REASONS.descriptorInvalid.reason);
  const decision = await decideRecordingRecovery(record, 'reattach');
  switch (decision.kind) {
    case 'unreachable':
      // The device did not answer: a retry once it answers again can still reattach.
      return unreattachable(DURABLE_RESOURCE_REASONS.ownerUnavailable.reason);
    case 'evidence':
      return await reattachEvidence({
        host,
        transport,
        device,
        input,
        descriptor: record.descriptor,
        evidence: decision.evidence,
        signal: params.signal,
      });
    case 'journal':
      return reattachJournal({ host, transport, input, descriptor: record.descriptor });
    case 'gone':
      return { status: 'missing' as const };
    case 'fenced':
      return unreattachable(DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason);
  }
}

/**
 * The exact-owner disposal of a dead owner's recording (ADR 0024 2.5). It discards what this
 * recording's own marker names; the boot only decides whether the record may also say the recording
 * ended, and that takes {@link provesNoVideoLeft} on the marker. A record with nothing on the device
 * is missing without a cause, and its journaled host video is never touched here.
 */
export async function cleanupAndroidRecording(params: {
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingCleanup']>[0];
  /** Cancels the read-only proof. A verified stop-and-delete that has begun is not canceled. */
  signal?: AbortSignal;
}): Promise<CleanupOutcome> {
  const record = recoveryParams({
    transport: params.transport,
    device: params.device,
    envelope: params.input.envelope,
    signal: params.signal,
  });
  if (!record)
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
    };
  // Journaled host video is finished and committed first; a disposal never confirms over it.
  if (journalsRecordingVideo(params.input.envelope.metadata)) return journaledVideoPending();
  const decision = await decideRecordingRecovery(record, 'cleanup');
  switch (decision.kind) {
    case 'unreachable':
      return {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.ownerUnavailable.reason,
      };
    case 'journal': // A journaled record returned above; this arm keeps the switch exhaustive.
      return journaledVideoPending();
    case 'gone':
      return { status: 'already-missing' };
    case 'fenced':
      return {
        status: 'cleanup-pending',
        reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
      };
    case 'evidence':
      return await discardEvidence(record, decision.evidence, decision.endedByBoot);
  }
}

function journaledVideoPending(): CleanupOutcome {
  return {
    status: 'cleanup-pending',
    reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
    message: 'Android recording journaled video that must be finished before it is discarded.',
  };
}

async function discardEvidence(
  record: DescriptorEvidenceParams,
  evidence: NativeManifest,
  endedByBoot: boolean,
): Promise<CleanupOutcome> {
  const { transport, signal } = record;
  const ended =
    endedByBoot &&
    provesNoVideoLeft({
      learned: record.envelope.metadata,
      manifest: evidence,
      lostRemotePath: await lostOnlyChunk(transport, evidence, signal),
    });
  signal?.throwIfAborted();
  const cleanup = await cleanupVerifiedAndroidEvidence(
    transport,
    evidence,
    record.descriptor.manifestPath,
  );
  if (!ended || !isConfirmedCleanup(cleanup)) return cleanup;
  return cleanup.status === 'cleaned'
    ? { status: 'cleaned', cause: 'boot-ended' }
    : { status: 'already-missing', cause: 'boot-ended' };
}

/**
 * A handle over a recording that only its record's journal still describes. It finishes the host
 * video the journal names; it holds no native evidence, so it removes nothing from the device and
 * completes only once the device answers that the journaled chunks are gone. A journal written before
 * the facts this needs were kept is not finishable, and stays retained.
 */
function reattachJournal(params: {
  host: PlatformRuntimeHost;
  transport: Transport;
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingReattach']>[0];
  descriptor: AndroidRecordingDescriptor;
}) {
  const { host, transport, input, descriptor } = params;
  const chunkCount = journaledChunkCount(input.envelope.metadata);
  const { startedAt } = descriptor;
  if (chunkCount === undefined || startedAt === undefined)
    return unreattachable(
      DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
      'Android recording journal is too old to finish without its device marker.',
    );
  const recording = inputFromDescriptor(input.envelope.sessionId, input.envelope.fence, descriptor);
  const handle = createScreenRecordingLiveHandle(snapshot(recording, startedAt), {
    finish: async (current, progress, signal) =>
      await finishFromJournal({
        host,
        transport,
        signal,
        recording: current,
        startedAtMs: startedAt,
        chunkCount,
        progress,
      }),
    // Nothing on the device is this handle's to remove; a disposal confirms nothing over the journal.
    forceCleanup: async () => journaledVideoPending(),
  });
  return { status: 'active' as const, handle: releasingOnlyOnDispose(handle) };
}

async function reattachEvidence(params: {
  host: PlatformRuntimeHost;
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingReattach']>[0];
  descriptor: AndroidRecordingDescriptor;
  evidence: NativeManifest;
  signal?: AbortSignal;
}) {
  const { host, transport, device, input, descriptor, evidence, signal } = params;
  if (evidence.completion !== undefined) {
    const observed = await observeCompletedEvidence(transport, evidence);
    if (observed.status !== 'terminal')
      return unreattachable(
        DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
        'Android recording completed evidence still names a live or unverifiable recorder.',
      );
    // The marker froze its disposition when the chunks were still owed a removal, so the replay
    // answers that field from the device in front of it (ADR 0024 2.3).
    const result = { ...evidence.completion, nativePathDisposition: 'retired' as const };
    if (observed.nativePathDisposition === 'retired')
      return {
        status: 'completed' as const,
        result,
        cleanup: { status: 'already-missing' as const },
      };
    // Chunks the device still shows are removed under the exact-owner checks of the verified cleanup,
    // and the export the marker names completes only once that removal is confirmed.
    const disposeEvidence = async () =>
      await cleanupVerifiedAndroidEvidence(transport, evidence, descriptor.manifestPath);
    const recording = inputFromDescriptor(
      input.envelope.sessionId,
      input.envelope.fence,
      descriptor,
    );
    const handle = createScreenRecordingLiveHandle(snapshot(recording, evidence.startedAt), {
      finish: async () => {
        const cleanup = await disposeEvidence();
        return isConfirmedCleanup(cleanup) ? { status: 'completed', result, cleanup } : cleanup;
      },
      forceCleanup: disposeEvidence,
    });
    return { status: 'active' as const, handle: releasingOnlyOnDispose(handle) };
  }
  if (evidence.pendingRemotePath !== undefined)
    return unreattachable(
      DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
      'Android recording launch was interrupted before its process identity was committed.',
    );
  const active = evidence.chunks.at(-1);
  if (!active) return { status: 'missing' as const };
  const running = await transport.inspect(
    { pid: active.remotePid, remotePath: active.remotePath, startTime: active.remoteStartTime },
    signal,
  );
  signal?.throwIfAborted();
  // A recorder that is not running is only finished with once the device has *answered* that its
  // artifact is gone: a probe that could not run leaves the recording finishable, so the caller can
  // pull it when the device answers again instead of being told a loss nobody observed (ADR 0024).
  // A stop that journaled a collected set or an export resumes from it, whatever the device kept.
  if (
    running !== 'owned-alive' &&
    !journalsRecordingVideo(input.envelope.metadata) &&
    (await transport.exists(active.remotePath, signal)) === false
  ) {
    signal?.throwIfAborted();
    return {
      ...unreattachable(
        DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
        'Android recording process ended before its artifact could be recovered.',
      ),
      // The next start's exact-owner cleanup can dispose of this recording only when its recorder is
      // proven gone; an unreadable identity or a foreign writer on the path would leave it pending,
      // so those keep the retry hint.
      ...(running === 'missing' || running === 'ownership-lost'
        ? { hint: ARTIFACT_GONE_HINT }
        : {}),
    };
  }
  const inputForHandle = inputFromDescriptor(
    input.envelope.sessionId,
    input.envelope.fence,
    descriptor,
  );
  const handle = createScreenRecordingLiveHandle(snapshot(inputForHandle, evidence.startedAt), {
    finish: async (current, progress, signal) =>
      await finalizeAndroidRecording({
        host,
        transport,
        evidence,
        manifestPath: descriptor.manifestPath,
        recording: current,
        startedAtMs: evidence.startedAt,
        reachedLimit: provesAndroidScreenRecordTermination(running),
        progress,
        recorderBootId: descriptor.recorderBootId,
        signal,
      }),
    forceCleanup: async (_current, signal) =>
      await cleanupAndroidRecording({ transport, device, input, signal }),
  });
  return { status: 'active' as const, handle: releasingOnlyOnDispose(handle) };
}

const ARTIFACT_GONE_HINT =
  'Nothing more can be recovered from this recording; its record and device files are kept. ' +
  'Close this session if this daemon still holds it, then run record start --scope device on ' +
  'this device from another session to discard them.';

/**
 * A reattached handle whose disposal releases only this request's authority over it. Native cleanup
 * stays behind an explicit, fenced `forceCleanup`, so a reattach canceled or left unused never
 * removes the recording's evidence.
 */
function releasingOnlyOnDispose(handle: ScreenRecordingLiveHandle): ScreenRecordingLiveHandle {
  return Object.freeze({ ...handle, [Symbol.asyncDispose]: async () => {} });
}

type CompletedEvidenceObservation =
  | Readonly<{ status: 'terminal'; nativePathDisposition: NativePathDisposition }>
  | Readonly<{ status: 'retained' }>;

async function observeCompletedEvidence(
  transport: Transport,
  evidence: NativeManifest,
): Promise<CompletedEvidenceObservation> {
  try {
    for (const chunk of evidence.chunks) {
      if (
        !provesAndroidScreenRecordTermination(
          await transport.inspect({
            pid: chunk.remotePid,
            remotePath: chunk.remotePath,
            startTime: chunk.remoteStartTime,
          }),
        )
      )
        return { status: 'retained' };
    }
    return {
      status: 'terminal',
      nativePathDisposition: await nativeChunksDisposition(transport, evidence.chunks),
    };
  } catch {
    return { status: 'retained' };
  }
}

function inputFromDescriptor(
  sessionId: string,
  fence: ScreenRecordingStartInput['fence'],
  descriptor: AndroidRecordingDescriptor,
): ScreenRecordingStartInput {
  return {
    sessionId,
    outputPath: descriptor.outputPath,
    ...(descriptor.clientOutputPath === undefined
      ? {}
      : { clientOutputPath: descriptor.clientOutputPath }),
    scope: descriptor.scope,
    showTouches: descriptor.showTouches,
    hideTouchesRequested: false,
    recordOnlySession: descriptor.recordOnlySession,
    ...(descriptor.activeSessionApp === undefined
      ? {}
      : { activeSessionApp: descriptor.activeSessionApp }),
    ...(descriptor.exportQuality === undefined ? {} : { exportQuality: descriptor.exportQuality }),
    ...(descriptor.fps === undefined ? {} : { fps: descriptor.fps }),
    fence,
  };
}

function unreattachable(reason: ResourceUnreattachableReason, message?: string) {
  return {
    status: 'unreattachable' as const,
    reason,
    ...(message === undefined ? {} : { message }),
  };
}
