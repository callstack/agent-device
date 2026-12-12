import crypto from 'node:crypto';
import path from 'node:path';
import type { DurableResourceEnvelope } from '@agent-device/contracts/durable-resource-envelope';
import type { ResourceOwnershipFence } from '@agent-device/contracts/platform-runtime';
import { deviceIdentity, sameDeviceIdentity, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  capitalizeDurableCaptureLabel,
  durableCaptureDiagnosticPrefix,
  type DurableCaptureRecordDefinition,
  type DurableCaptureResourceRecord,
} from '../durable-capture/index.ts';
import type { DurableCaptureAdmissionLedger } from './durable-capture-admission-ledger.ts';

export function createNextDurableCaptureFence<K extends string, C>(
  definition: DurableCaptureRecordDefinition<K, C>,
  params: {
    admissionLedger: DurableCaptureAdmissionLedger;
    resourcePath: string;
    device: DeviceInfo;
  },
): ResourceOwnershipFence {
  params.admissionLedger.assertStartAllowed(params.device);
  assertNoConflictingManifest(definition, params.resourcePath, params.device);
  const current = definition.store.read(params.resourcePath);
  return Object.freeze({
    token: crypto.randomUUID(),
    generation: current.status === 'decoded' ? current.envelope.fence.generation + 1 : 1,
  });
}

/**
 * The open records that refuse a start, and the sessions directory they were listed from.
 * `onStartDevice` is false only for a record at the start's own path that another device left.
 */
export type DurableCaptureStartConflicts<K extends string> = Readonly<{
  sessionsDir: string;
  records: readonly DurableCaptureStartConflict<K>[];
}>;

type DurableCaptureStartConflict<K extends string> = Readonly<{
  resourcePath: string;
  envelope: DurableResourceEnvelope<K>;
  onStartDevice: boolean;
}>;

/**
 * The records a start at `resourcePath` on `device` must wait for: every non-completed record
 * at that path or on that device. The start refusal and the start-time settle both read this
 * list, so what a start settles is exactly what it would refuse on. An unreattachable record
 * throws, because no replacement capture is safe beside it.
 */
export function listDurableCaptureStartConflicts<K extends string, C>(
  definition: DurableCaptureRecordDefinition<K, C>,
  resourcePath: string,
  device: DeviceInfo,
): DurableCaptureStartConflicts<K> {
  const startDevice = deviceIdentity(device);
  const sessionsDir = path.dirname(path.dirname(resourcePath));
  const records: DurableCaptureStartConflict<K>[] = [];
  for (const existingPath of definition.store.list(sessionsDir)) {
    const existing = definition.store.read(existingPath);
    if (existing.status === 'unreattachable') {
      throw unreattachableRecordError(definition, existingPath, existing);
    }
    if (existing.status !== 'decoded' || existing.envelope.lifecycle === 'completed') continue;
    const onStartDevice = sameDeviceIdentity(existing.envelope.device, startDevice);
    if (onStartDevice || existingPath === resourcePath) {
      records.push({ resourcePath: existingPath, envelope: existing.envelope, onStartDevice });
    }
  }
  return { sessionsDir, records };
}

/**
 * The refusal an unreadable record gets, now with the two names that identify it: the record cannot
 * decode, so it cannot name its own session, and the directory it was listed from is a
 * `safeSessionName` output that can never itself carry a path. A request's diagnostics record is
 * fetchable by a remote caller (#1801), so this event and these details carry those two names and
 * the typed reason, and never the blocking record's path. The refusal itself, its reason, and its
 * retain-for-manual-recovery hint are unchanged; nothing here terminalizes, quarantines, or removes
 * the record.
 */
function unreattachableRecordError<K extends string, C>(
  definition: DurableCaptureRecordDefinition<K, C>,
  blockingPath: string,
  record: DurableCaptureResourceRecord<K> & { status: 'unreattachable' },
): AppError {
  const sessionDirectory = path.basename(path.dirname(blockingPath));
  const fileName = path.basename(blockingPath);
  emitDiagnostic({
    level: 'warn',
    phase: `${durableCaptureDiagnosticPrefix(definition.resourceKind)}_start_preflight_record_unreattachable`,
    data: {
      sessionDirectory,
      fileName,
      reason: record.reason,
      ...(record.version === undefined ? {} : { version: record.version }),
    },
  });
  return new AppError(
    'COMMAND_FAILED',
    `${capitalizeDurableCaptureLabel(articleFor(definition.displayName))} ${definition.displayName} recovery record is unreattachable: ${record.message}`,
    {
      reason: record.reason,
      retriable: false,
      sessionDirectory,
      fileName,
      hint: `Retain the corrupt or future-version ${definition.displayName} manifest "${fileName}" of session directory "${sessionDirectory}" for manual recovery; no replacement capture is safe.`,
    },
  );
}

function assertNoConflictingManifest<K extends string, C>(
  definition: DurableCaptureRecordDefinition<K, C>,
  resourcePath: string,
  device: DeviceInfo,
): void {
  const [conflict] = listDurableCaptureStartConflicts(definition, resourcePath, device).records;
  if (!conflict) return;
  const session = conflict.envelope.sessionId;
  const otherDevice = conflict.onStartDevice ? undefined : conflict.envelope.device.id;
  throw new AppError(
    'COMMAND_FAILED',
    `${capitalizeDurableCaptureLabel(articleFor(definition.displayName))} ${definition.displayName} resource for this ${otherDevice ? 'session' : 'device'} has not reached a confirmed terminal state`,
    {
      reason: DURABLE_RESOURCE_REASONS.cleanupUnconfirmed.reason,
      session,
      hint: otherDevice
        ? `The open ${definition.displayName} record of session "${session}" is on device "${otherDevice}". Stop it in that session, or start this one under another session name.`
        : `The open ${definition.displayName} record belongs to session "${session}". Stop or close that session, or retry once its device is reachable; exact-owner cleanup must confirm it before a replacement starts.`,
    },
  );
}

function articleFor(value: string): 'a' | 'an' {
  return /^[aeiou]/i.test(value) ? 'an' : 'a';
}
