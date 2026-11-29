import { DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import type {
  CleanupOutcome,
  ResourceUnreattachableReason,
} from '@agent-device/contracts/durable-resource';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type {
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
import { nativeChunksDisposition } from './chunks.ts';
import type { NativePathDisposition } from '@agent-device/contracts/recording-native-path';
import { snapshot } from './live-snapshot.ts';
import { collectedChunkCount } from './finalize.ts';
import {
  finishFromCollectedCopy,
  finishRecoveredRecording,
  RECOVERED_COLLECTED_PATH_KEY,
} from './recovered-export.ts';
import { readStopCheckpoints } from '@agent-device/capture-kit/recording-stop-sequence';
import { chunkPathAt } from '@agent-device/capture-kit/recording-output-path';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;
type Envelope = Parameters<
  ScreenRecordingRuntimeOperations['screenRecordingCleanup']
>[0]['envelope'];

export type DescriptorEvidence =
  | Readonly<{ status: 'matched'; evidence: NativeManifest }>
  | Readonly<{ status: 'transport-unavailable' | 'ownership-lost' }>
  | Readonly<{ status: 'boot-ended'; recorderLiveAtMs: number }>;

/**
 * `boot-ended`: the device holds no matching evidence and has finished a boot that began after this
 * recording's recorder was seen running, so that recorder is gone (ADR 0040).
 */
async function readDescriptorEvidence(params: {
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  envelope: Envelope;
  descriptor: AndroidRecordingDescriptor;
  signal?: AbortSignal;
}): Promise<DescriptorEvidence> {
  const { transport, device, envelope, descriptor } = params;
  if (descriptor.transportMode !== transport.mode) return { status: 'transport-unavailable' };
  const nativeRead = await transport.readManifest(descriptor.manifestPath);
  if (nativeRead.status === 'unavailable') return { status: 'transport-unavailable' };
  const evidence =
    nativeRead.status === 'read' ? decodeNativeManifest(nativeRead.contents) : undefined;
  if (
    evidence &&
    nativeManifestMatchesEnvelope(evidence, device, envelope) &&
    nativeManifestMatchesDescriptor(evidence, descriptor)
  )
    return { status: 'matched', evidence };
  const { recorderLiveAtMs } = descriptor;
  if (recorderLiveAtMs === undefined) return { status: 'ownership-lost' };
  const boot = await transport.observeBootTimeMs(params.signal);
  return boot.observed && boot.bootedAtMs > recorderLiveAtMs
    ? { status: 'boot-ended', recorderLiveAtMs }
    : { status: 'ownership-lost' };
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

export async function reattachAndroidRecording(params: {
  host: PlatformRuntimeHost;
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingReattach']>[0];
  signal?: AbortSignal;
}) {
  const { host, transport, device, input } = params;
  const parsed = androidScreenRecordingDescriptorCodec.decode(input.envelope.descriptor.body);
  if (parsed.status !== 'decoded')
    return unreattachable(DURABLE_RESOURCE_REASONS.descriptorInvalid.reason);
  const recovered = await readDescriptorEvidence({
    transport,
    device,
    envelope: input.envelope,
    descriptor: parsed.descriptor,
    signal: params.signal,
  });
  if (recovered.status === 'boot-ended')
    return (
      (await collectedCopyHandle(host, input, parsed.descriptor, recovered.recorderLiveAtMs)) ?? {
        status: 'missing' as const,
      }
    );
  if (recovered.status !== 'matched')
    return unreattachable(
      recovered.status === 'transport-unavailable'
        ? DURABLE_RESOURCE_REASONS.ownerUnavailable.reason
        : DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
    );
  return await reattachEvidence({
    host,
    transport,
    device,
    input,
    descriptor: parsed.descriptor,
    evidence: recovered.evidence,
    signal: params.signal,
  });
}

/** The copy a stop collected on the host, for a recording whose device boot has ended. */
async function collectedCopyHandle(
  host: PlatformRuntimeHost,
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingReattach']>[0],
  descriptor: AndroidRecordingDescriptor,
  startedAtMs: number,
) {
  const metadata = input.envelope.metadata;
  const learned = readStopCheckpoints(metadata);
  const count = collectedChunkCount(metadata);
  const stored = metadata?.[RECOVERED_COLLECTED_PATH_KEY];
  const collectedPath = typeof stored === 'string' ? stored : learned.collectedPath;
  if (count === undefined || collectedPath === undefined) return undefined;
  if (learned.finalization === undefined) {
    for (let index = 1; index <= count; index += 1) {
      try {
        await host.screenRecording.finalize.sniff({
          outputPath: chunkPathAt(collectedPath, index),
        });
      } catch {
        return undefined;
      }
    }
  }
  const recording = inputFromDescriptor(input.envelope.sessionId, input.envelope.fence, descriptor);
  const handle = createScreenRecordingLiveHandle(snapshot(recording, startedAtMs), {
    finish: async (current, progress) =>
      await finishFromCollectedCopy({
        host,
        recording: current,
        sessionId: input.envelope.sessionId,
        startedAtMs,
        collectedPath,
        count,
        progress,
      }),
    forceCleanup: async () => ({ status: 'already-missing' }) as const,
  });
  return { status: 'active' as const, handle };
}

export async function cleanupAndroidRecording(params: {
  transport: Transport;
  device: Parameters<typeof nativeManifestMatchesEnvelope>[1];
  input: Parameters<ScreenRecordingRuntimeOperations['screenRecordingCleanup']>[0];
}): Promise<CleanupOutcome> {
  const parsed = androidScreenRecordingDescriptorCodec.decode(
    params.input.envelope.descriptor.body,
  );
  if (parsed.status !== 'decoded')
    return {
      status: 'cleanup-pending',
      reason: DURABLE_RESOURCE_REASONS.manualRecoveryRequired.reason,
    };
  const recovered = await readDescriptorEvidence({
    transport: params.transport,
    device: params.device,
    envelope: params.input.envelope,
    descriptor: parsed.descriptor,
  });
  if (recovered.status === 'boot-ended') return { status: 'already-missing' };
  if (recovered.status !== 'matched')
    return recovered.status === 'transport-unavailable'
      ? { status: 'cleanup-pending', reason: DURABLE_RESOURCE_REASONS.ownerUnavailable.reason }
      : { status: 'cleanup-pending', reason: DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason };
  return await cleanupVerifiedAndroidEvidence(
    params.transport,
    recovered.evidence,
    parsed.descriptor.manifestPath,
  );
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
  const { transport, evidence } = params;
  if (evidence.completion !== undefined) {
    const observed = await observeCompletedEvidence(transport, evidence);
    if (observed.status === 'terminal')
      return {
        status: 'completed' as const,
        // The marker froze its disposition when the chunks were still owed a removal, so the replay
        // answers that field from the device in front of it (ADR 0024 2.3). A recording whose chunks
        // were disposed of while the daemon was down is not still owed a retirement.
        result: {
          ...evidence.completion,
          nativePathDisposition: observed.nativePathDisposition,
        },
      };
    return unreattachable(
      DURABLE_RESOURCE_REASONS.ownershipFenceLost.reason,
      'Android recording completed evidence still names a live or unverifiable recorder.',
    );
  }
  if (evidence.pendingRemotePath !== undefined && evidence.chunks.length === 0)
    return unreattachable(
      DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
      'Android recording launch was interrupted before its process identity was committed.',
    );
  const active = evidence.chunks.at(-1);
  if (!active) return { status: 'missing' as const };
  const running = await transport.inspect({
    pid: active.remotePid,
    remotePath: active.remotePath,
    startTime: active.remoteStartTime,
  });
  // A recorder that is not running is only finished with once the device has *answered* that its
  // artifact is gone: a probe that could not run leaves the recording finishable, so the caller can
  // pull it when the device answers again instead of being told a loss nobody observed (ADR 0024).
  // A longer recording still owes the export its other chunks.
  if (
    evidence.chunks.length === 1 &&
    evidence.pendingRemotePath === undefined &&
    running !== 'owned-alive' &&
    (await transport.exists(active.remotePath)) === false
  )
    return unreattachable(
      DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
      'Android recording process ended before its artifact could be recovered.',
    );
  return { status: 'active' as const, handle: recoveredHandle(params) };
}

/** Disposal removes only host files this handle pulled and had not journaled. */
function recoveredHandle(params: Parameters<typeof reattachEvidence>[0]) {
  const { host, transport, device, input, descriptor, evidence } = params;
  const recording = inputFromDescriptor(input.envelope.sessionId, input.envelope.fence, descriptor);
  const unjournaled = new Set<string>();
  const discardUnjournaled = async () => {
    for (const filePath of unjournaled) await host.screenRecording.outputs.remove(filePath);
    unjournaled.clear();
  };
  let nativeCleanupConfirmed = false;
  return createScreenRecordingLiveHandle(snapshot(recording, evidence.startedAt), {
    finish: async (current, progress) => {
      try {
        const outcome = await finishRecoveredRecording({
          host,
          transport,
          evidence,
          manifestPath: descriptor.manifestPath,
          recording: current,
          sessionId: input.envelope.sessionId,
          progress,
          signal: params.signal,
          unjournaled,
        });
        nativeCleanupConfirmed = true;
        return outcome;
      } catch (error) {
        await discardUnjournaled();
        throw error;
      }
    },
    forceCleanup: async () => {
      if (nativeCleanupConfirmed) return { status: 'cleaned' } as const;
      await discardUnjournaled();
      return await cleanupAndroidRecording({ transport, device, input });
    },
  });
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
