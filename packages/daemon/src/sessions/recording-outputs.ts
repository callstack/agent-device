import fs from 'node:fs';
import { outputFileIdentity } from '@agent-device/host-kit/file';
import { screenRecordingResourceStore } from '@agent-device/capture-kit/screen-recording-resource-store';
import { chunkPathAt } from '@agent-device/capture-kit/recording-output-path';
import { deriveRecordingTelemetryPath } from '@agent-device/capture-kit/recording-telemetry';
import type { ReplaySuiteRecordingArtifact } from '@agent-device/contracts/replay';
import type { SessionStore } from '../core/session-store.ts';
import { normalizeTenantId } from '@agent-device/contracts/daemon-http';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { readStoredCompletion } from '@agent-device/capture-kit/screen-recording-stop-recovery';
import { readDurableCaptureSettledByRecovery } from '@agent-device/capture-kit/durable-capture';
import type { SessionRef } from '../core/session-state.ts';
import type { DurableResourceEnvelope } from '@agent-device/contracts/durable-resource-envelope';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
import { SCREEN_RECORDING_OUTPUT_REASONS } from '@agent-device/contracts/screen-recording-runtime';
import { isRecord } from '@agent-device/kernel/record';
import { tenantPublicSessionName } from '../core/session-tenant-scope.ts';
import {
  commitRecordingFileOutputs,
  leasedOutputRefusal,
  recordingFilesUnregistered,
} from '../resources/artifact-tracking.ts';
import {
  recordingOutputLeaseVerifier,
  recordingStopArtifacts,
} from './handlers/record-runtime-response.ts';

type RecordingEnvelope = DurableResourceEnvelope<'screen-recording'>;

function readVerifiedRecording(envelope: RecordingEnvelope) {
  const { metadata } = envelope;
  const completion = readStoredCompletion(metadata);
  const verified = metadata?.remoteCaptureExport;
  if (
    envelope.lifecycle !== 'completed' ||
    !completion ||
    metadata?.remoteCaptureOutput !== true ||
    completion.outPath !== metadata.remoteCapturePath ||
    metadata.remoteCaptureReservation !== envelope.fence.token ||
    !isRecord(verified) ||
    !Array.isArray(verified.identities) ||
    typeof verified.completedAt !== 'number' ||
    !Number.isFinite(verified.completedAt)
  )
    throw leasedOutputRefusal('Recording');
  const { identities } = verified;
  const artifacts = recordingStopArtifacts(completion);
  if (artifacts.length !== identities.length) throw leasedOutputRefusal('Recording');
  const files = artifacts.map((artifact, index) => {
    const sourceIdentity = identities[index];
    if (typeof sourceIdentity !== 'string') throw leasedOutputRefusal('Recording');
    const artifactId = `${envelope.fence.token}-${index + 1}`;
    return { ...artifact, path: artifact.path!, sourceIdentity, artifactId };
  });
  return {
    completion,
    files,
    producer: recordingProducer(metadata),
  };
}

export function retainSessionRecording(ref: SessionRef, envelope: RecordingEnvelope): void {
  const { metadata } = envelope;
  if (
    metadata?.remoteCaptureOutput !== true ||
    metadata.remoteCaptureLifetime !== ref.lifetime.journalId ||
    metadata.remoteCaptureTenantId === null ||
    metadata.suiteRecordingArchivePath !== undefined ||
    // Recovery never publishes the record it committed (ADR 0024); `commitRecordingOutputs` relies on
    // this to answer a later stop for it.
    readDurableCaptureSettledByRecovery(envelope)
  )
    return;
  try {
    commitRecordingOutputs(envelope, true);
  } catch (error) {
    emitDiagnostic({
      level: 'warn',
      phase: 'leased_session_recording_retention_failed',
      data: {
        session: ref.address,
        error: errorMessage(error),
        hasExportProof: metadata.remoteCaptureExport !== undefined,
      },
    });
  }
}

function recordingProducer(metadata: RecordingEnvelope['metadata']) {
  const leaseVerifier = recordingOutputLeaseVerifier(metadata);
  const lifetimeId = metadata?.remoteCaptureLifetime;
  const stored = metadata?.remoteCaptureTenantId;
  const tenantId = normalizeTenantId(stored);
  if (
    leaseVerifier === undefined ||
    typeof lifetimeId !== 'string' ||
    (stored === null ? leaseVerifier !== null : !tenantId || tenantId !== stored)
  ) {
    throw leasedOutputRefusal('Recording');
  }
  return { lifetimeId, tenantId, leaseVerifier };
}

export function commitRecordingOutputs(envelope: RecordingEnvelope, publish: boolean) {
  const recording = readVerifiedRecording(envelope);
  // Recovery committed this record and nothing publishes such a record (ADR 0024). While its export is
  // still the verified file on the host, the caller is told where it is. Any other record without a
  // held entry keeps its expiry answer.
  if (
    !publish &&
    readDurableCaptureSettledByRecovery(envelope) &&
    recordingFilesUnregistered(recording.files)
  ) {
    throw unpublishedRecordingRefusal(recording.completion.outPath);
  }
  return publishVerifiedRecording(envelope, recording, publish);
}

function unpublishedRecordingRefusal(outPath: string): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'This recording was settled while the daemon restarted, so it was not published for download.',
    {
      reason: SCREEN_RECORDING_OUTPUT_REASONS.notPublished.reason,
      outPath,
      retriable: false,
      hint: `The export is on the daemon host at ${outPath}. Copy it from there; record stop cannot publish it for download.`,
    },
  );
}

function publishVerifiedRecording(
  envelope: RecordingEnvelope,
  { producer, files }: ReturnType<typeof readVerifiedRecording>,
  publish: boolean,
) {
  return commitRecordingFileOutputs(
    files,
    producer,
    producer.tenantId
      ? tenantPublicSessionName(producer.tenantId, envelope.sessionId)
      : envelope.sessionId,
    publish,
  );
}

export async function collectSuiteRecordingOutputs(
  store: SessionStore,
  ref: SessionRef,
): Promise<ReplaySuiteRecordingArtifact[] | null> {
  const copied: string[] = [];
  try {
    const record = screenRecordingResourceStore.read(
      screenRecordingResourceStore.resolvePath(store.resolveSessionDir(ref.address)),
    );
    if (record.status !== 'decoded' || record.envelope.lifecycle !== 'completed') return [];
    const { envelope } = record;
    const archivePath = envelope.metadata?.suiteRecordingArchivePath;
    if (
      typeof archivePath !== 'string' ||
      envelope.metadata?.remoteCaptureLifetime !== ref.lifetime.journalId
    )
      return [];

    const recording = readVerifiedRecording(envelope);
    const { completion, files } = recording;
    const archivePaths = [
      archivePath,
      ...(completion.chunks?.slice(1).map(({ index }) => chunkPathAt(archivePath, index)) ?? []),
      ...(completion.telemetryPath ? [deriveRecordingTelemetryPath(archivePath)] : []),
    ];
    for (const [index, file] of files.entries()) {
      const target = archivePaths[index]!;
      await assertArchiveSource(file.path, file.sourceIdentity);
      await fs.promises.copyFile(
        file.path,
        target,
        fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE,
      );
      copied.push(target);
      await assertArchiveSource(file.path, file.sourceIdentity);
    }
    return publishVerifiedRecording(envelope, recording, true).map(
      ({ artifactId, fileName }, index) => ({
        session: ref.address,
        artifactId,
        fileName,
        path: copied[index],
      }),
    );
  } catch (error) {
    await Promise.allSettled(copied.map((file) => fs.promises.unlink(file)));
    emitDiagnostic({
      level: 'warn',
      phase: 'suite_recording_collection_failed',
      data: { session: ref.address, error: errorMessage(error) },
    });
    return null;
  }
}

async function assertArchiveSource(file: string, identity: string): Promise<void> {
  if (outputFileIdentity(await fs.promises.lstat(file)) !== identity)
    throw new Error('Recording export changed before archive publication.');
}
