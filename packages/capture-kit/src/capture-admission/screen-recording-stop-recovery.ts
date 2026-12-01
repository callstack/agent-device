import fs from 'node:fs';
import type { JsonObject } from '@agent-device/contracts/client';
import { isRecordingScope, type RecordingAppIdentity } from '@agent-device/contracts/recording';
import { isNativePathDisposition } from '@agent-device/contracts/recording-native-path';
import { isStopObservation } from '@agent-device/contracts/recording-stop-observation';
import type {
  ScreenRecordingChunk,
  ScreenRecordingCompletion,
} from '@agent-device/contracts/screen-recording-runtime';
import type { DurableResourceEnvelope } from '@agent-device/contracts/durable-resource-envelope';
import { deviceIdentity, sameDeviceIdentity, type DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  DURABLE_RESOURCE_REASONS,
  RUNTIME_CONTRACT_REASONS,
} from '@agent-device/kernel/errors';
import { isRecord } from '@agent-device/kernel/record';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { ResourceEndedCause } from '@agent-device/contracts/durable-resource';
import type { DurableCaptureResourceRecord } from '../durable-capture/index.ts';
import { readDurableCaptureEndedCause } from '../durable-capture/transitions.ts';
import {
  SCREEN_RECORDING_COMPLETION_METADATA_KEY,
  screenRecordingResourceStore,
} from './screen-recording-resource-store.ts';

/**
 * What a `record stop` owes a session, decided from the durable recording manifest alone.
 *
 * A caller that stopped waiting while the daemon was still exporting leaves a `completed` manifest
 * behind: the export exists on the daemon host, but its response never reached the caller. Serving
 * that response from the manifest is what makes a retried `record stop` a supported recovery instead
 * of a dead end. Only a response that is whole and whose file survived is served — a caller is never
 * handed a path it cannot download.
 */
export type ScreenRecordingStopRecovery =
  | Readonly<{
      kind: 'completed';
      completion: ScreenRecordingCompletion;
      envelope: DurableResourceEnvelope<'screen-recording'>;
    }>
  | Readonly<{
      kind: 'open';
      resourcePath: string;
      envelope: DurableResourceEnvelope<'screen-recording'>;
    }>
  /** The device proved the recorder ended before any export, and the record settled with that proof. */
  | Readonly<{
      kind: 'ended';
      cause: ResourceEndedCause;
      envelope: DurableResourceEnvelope<'screen-recording'>;
    }>
  | Readonly<{ kind: 'none' }>;

const OPTIONAL_RESPONSE_FIELDS = [
  'clientOutPath',
  'telemetryPath',
  'warning',
  'overlayWarning',
] as const;

type ScreenRecordingManifestParams = Readonly<{
  sessionName: string;
  sessionStore: Readonly<{ resolveSessionDir(name: string): string }>;
}>;

export function resolveScreenRecordingStopRecovery(
  params: ScreenRecordingManifestParams &
    Readonly<{
      device: DeviceInfo;
      admittedEnvelope?: DurableResourceEnvelope<'screen-recording'>;
    }>,
): ScreenRecordingStopRecovery {
  const resourcePath = screenRecordingResourceStore.resolvePath(
    params.sessionStore.resolveSessionDir(params.sessionName),
  );
  const record = params.admittedEnvelope
    ? { status: 'decoded' as const, envelope: params.admittedEnvelope }
    : screenRecordingResourceStore.read(resourcePath);
  if (record.status !== 'decoded') return { kind: 'none' };
  assertManifestBelongsToRequest(params, record.envelope);
  if (record.envelope.lifecycle !== 'completed')
    return { kind: 'open', resourcePath, envelope: record.envelope };
  const { metadata } = record.envelope;
  const stored = readStoredCompletion(metadata);
  if (stored !== undefined && owesRunnerDeviceFile(record.envelope, stored)) {
    throw unsettledNativePathError(stored);
  }
  const completion =
    metadata?.remoteCaptureOutput === true
      ? stored
      : readReplayableStoredCompletion(metadata, record.envelope);
  const cause =
    completion === undefined ? readDurableCaptureEndedCause(record.envelope) : undefined;
  if (cause !== undefined) return { kind: 'ended', cause, envelope: record.envelope };
  if (completion === undefined) {
    emitDiagnostic({
      level: 'warn',
      phase: 'screen_recording_completed_manifest_unreplayable',
      data: { resourcePath },
    });
    return { kind: 'none' };
  }
  return { kind: 'completed', completion, envelope: record.envelope };
}

/**
 * Whether a stored completion still owes the removal of a recording file a runner wrote on the
 * device. A record committed before that removal had to be confirmed can name one; it is never
 * replayed as a settled stop, because nothing confirmed the file is gone, and only a fenced
 * reconciliation can settle it. Other backends' completions replay as they were committed.
 */
function owesRunnerDeviceFile(
  envelope: DurableResourceEnvelope<'screen-recording'>,
  completion: ScreenRecordingCompletion,
): boolean {
  const body = envelope.descriptor.body;
  return (
    isRecord(body) &&
    body.backend === 'runner' &&
    typeof body.remotePath === 'string' &&
    completion.nativePathDisposition !== undefined &&
    completion.nativePathDisposition !== 'retired'
  );
}

function unsettledNativePathError(completion: ScreenRecordingCompletion): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `The recording was exported to ${completion.clientOutPath ?? completion.outPath}, but its ` +
      "recorder's own file was never confirmed removed.",
    {
      reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
      cleanupStatus: 'cleanup-pending',
      retriable: false,
      hint:
        'Use the export at that path. Its record predates confirmed removal, so the recorder file ' +
        'stays until it is reconciled; record stop cannot settle it.',
    },
  );
}

/** Whether the session's manifest recorded a terminal recording, even one with no serveable file. */
export function screenRecordingManifestIsTerminal(params: ScreenRecordingManifestParams): boolean {
  const { record } = readSessionManifest(params);
  return record.status === 'decoded' && record.envelope.lifecycle === 'completed';
}

function readSessionManifest(params: ScreenRecordingManifestParams): Readonly<{
  resourcePath: string;
  record: DurableCaptureResourceRecord<'screen-recording'>;
}> {
  const resourcePath = screenRecordingResourceStore.resolvePath(
    params.sessionStore.resolveSessionDir(params.sessionName),
  );
  return { resourcePath, record: screenRecordingResourceStore.read(resourcePath) };
}

function assertManifestBelongsToRequest(
  params: Readonly<{ sessionName: string; device: DeviceInfo }>,
  envelope: DurableResourceEnvelope<'screen-recording'>,
): void {
  if (envelope.sessionId !== params.sessionName) {
    throw new AppError(
      'COMMAND_FAILED',
      'Screen recording recovery record does not belong to the requested session',
      { reason: RUNTIME_CONTRACT_REASONS.invalid.reason },
    );
  }
  if (!sameDeviceIdentity(envelope.device, deviceIdentity(params.device))) {
    throw new AppError(
      'COMMAND_FAILED',
      'Screen recording recovery device does not match the selected device',
      { reason: RUNTIME_CONTRACT_REASONS.invalid.reason },
    );
  }
}

/**
 * The stop response the manifest stored, or nothing when it cannot be served. The envelope store
 * has already bounded this metadata to frozen plain JSON, so what this reader still has to establish
 * is that the stored response answers correctly: the path it serves, the caller-side paths a remote
 * download is named after, and the duration the response subtracts.
 *
 * It owns the surviving-file check on top of that, because every caller is answered with the path the
 * record names: two reach this reader — a stop whose response never reached its caller, and a finish
 * that reached the record after another caller committed it — and neither may hand over a file that is
 * gone. A caller never receives a path it cannot download.
 */
export function readReplayableStoredCompletion(
  metadata: JsonObject | undefined,
  envelope: DurableResourceEnvelope<'screen-recording'>,
): ScreenRecordingCompletion | undefined {
  const completion = readStoredCompletion(metadata);
  return completion &&
    !owesRunnerDeviceFile(envelope, completion) &&
    fs.existsSync(completion.outPath)
    ? completion
    : undefined;
}

export function readStoredCompletion(
  metadata: JsonObject | undefined,
): ScreenRecordingCompletion | undefined {
  const stored = metadata?.[SCREEN_RECORDING_COMPLETION_METADATA_KEY];
  if (
    !isRecord(stored) ||
    !isServedCompletion(stored) ||
    !isWholeOptionalResponse(stored) ||
    !isWholeStopFacts(stored)
  ) {
    return undefined;
  }
  return stored as unknown as ScreenRecordingCompletion;
}

/** The values a stop response computes on rather than repeats. */
function isServedCompletion(stored: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(stored.outPath) &&
    isNonEmptyString(stored.backend) &&
    isFiniteNumber(stored.startedAt) &&
    isFiniteNumber(stored.completedAt) &&
    (stored.capturedDurationMs === undefined || isFiniteNumber(stored.capturedDurationMs)) &&
    isRecordingScope(stored.scope) &&
    typeof stored.showTouches === 'boolean' &&
    typeof stored.recordOnlySession === 'boolean'
  );
}

/** Optional response fields the builder hands to `path.basename` must be whole when present. */
function isWholeOptionalResponse(stored: Record<string, unknown>): boolean {
  return (
    OPTIONAL_RESPONSE_FIELDS.every((field) => isOptionalText(stored[field])) &&
    isOptionalAppIdentity(stored.activeSessionApp) &&
    isOptionalChunks(stored.chunks)
  );
}

/**
 * The two ADR 0024 facts, when an older manifest has them at all. A word that no backend could have
 * reported is not re-served: recovery has no way to reconstruct what the recorder did, and a made-up
 * `confirmed` would disclose a termination nobody observed.
 */
function isWholeStopFacts(stored: Record<string, unknown>): boolean {
  return (
    (stored.stopObservation === undefined || isStopObservation(stored.stopObservation)) &&
    (stored.nativePathDisposition === undefined ||
      isNativePathDisposition(stored.nativePathDisposition))
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOptionalText(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyString(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isAppIdentity(value: unknown): value is RecordingAppIdentity {
  if (!isRecord(value) || !isNonEmptyString(value.bundleId)) return false;
  return isOptionalText(value.name);
}

function isOptionalAppIdentity(value: unknown): value is RecordingAppIdentity | undefined {
  return value === undefined || isAppIdentity(value);
}

function isChunks(value: unknown): value is readonly ScreenRecordingChunk[] {
  return (
    Array.isArray(value) &&
    value.every(
      (chunk) =>
        isRecord(chunk) &&
        Number.isFinite(chunk.index) &&
        isNonEmptyString(chunk.path) &&
        isOptionalText(chunk.clientOutPath),
    )
  );
}

function isOptionalChunks(value: unknown): value is readonly ScreenRecordingChunk[] | undefined {
  return value === undefined || isChunks(value);
}
