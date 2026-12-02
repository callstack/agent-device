import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import { normalizeTenantId, tenantScopedSessionName } from '@agent-device/contracts/daemon-http';
import { leaseScopeFromRequest } from '@agent-device/contracts/lease-scope';
import { parsePerfRuntimeRequest } from '@agent-device/capture-kit/perf-runtime-plan';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import {
  AppError,
  CAPTURE_IDENTITY_REASONS,
  isRequestCanceledDetails,
} from '@agent-device/kernel/errors';
import { acquireProcessLock, publishFileSync, withProcessLock } from '@agent-device/host-kit/file';
import {
  isProcessAlive,
  isProcessPid,
  readCurrentOwnerIdentity,
} from '@agent-device/host-kit/process';

type Capture = { action: 'start' | 'stop'; family: string };
type Send = (req: DaemonWireRequest) => Promise<DaemonResponse>;
type Active = { generation: string; destination?: string; order: number };
type Pending = { generation: string; order: number; pid?: number };
type CaptureCertainty = 'settled' | 'unknown' | 'foreign';
type RecordState = {
  active?: Active;
  pending: Pending[];
  certainty: CaptureCertainty;
  nextOrder: number;
  confirmedOrder?: number;
  daemonStartOrder?: number;
};
const stopRecords = new WeakMap<
  DaemonWireRequest,
  { file: string; generation?: string; foreignBeforeStop?: string }
>();

function captureOf(req: DaemonWireRequest): Capture | undefined {
  if (req.command === 'trace') {
    const action = req.positionals?.[0]?.toLowerCase();
    return action === 'start' || action === 'stop' ? { action, family: 'trace' } : undefined;
  }
  if (req.command !== 'perf') return undefined;
  try {
    const parsed = parsePerfRuntimeRequest({
      positionals: req.positionals,
      outPath: req.flags?.out,
    });
    if ((parsed.area === 'cpu' || parsed.area === 'trace') && parsed.action !== 'report') {
      return { action: parsed.action, family: `perf:${parsed.area}:${parsed.kind}` };
    }
  } catch {
    // Let command dispatch report invalid grammar without touching capture state.
  }
  return undefined;
}

function sessionRecordDir(stateDir: string, baseUrl: string, req: DaemonWireRequest): string {
  const scope = leaseScopeFromRequest(req);
  const isolation = req.meta?.sessionIsolation ?? req.flags?.sessionIsolation;
  // A tenant label alone does not establish that the daemon scopes session names.
  const tenant = isolation === 'tenant' ? normalizeTenantId(scope.tenantId) : undefined;
  const session = tenant ? tenantScopedSessionName(tenant, req.session) : req.session;
  const key = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        baseUrl.replace(/\/+$/, ''),
        scope.tenantId ?? null,
        scope.runId ?? null,
        scope.leaseId ?? null,
        session ?? null,
        req.token,
      ]),
    )
    .digest('hex');
  return path.join(stateDir, 'remote-connections', 'capture-destinations', key);
}

function recordFile(
  stateDir: string,
  baseUrl: string,
  req: DaemonWireRequest,
  family: string,
): string {
  const key = crypto.createHash('sha256').update(family).digest('hex');
  return path.join(sessionRecordDir(stateDir, baseUrl, req), `${key}.json`);
}

function readRecord(file: string): RecordState | undefined {
  let serialized: string;
  try {
    serialized = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    invalidRecord(error);
  }
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch (error) {
    invalidRecord(error);
  }
  if (!isRecordState(value)) invalidRecord();
  return value;
}

function isPending(value: unknown): value is Pending {
  if (typeof value !== 'object' || value === null) return false;
  const pending = value as Partial<Pending>;
  return (
    typeof pending.generation === 'string' &&
    (pending.pid === undefined || isProcessPid(pending.pid)) &&
    Number.isSafeInteger(pending.order) &&
    (pending.order ?? 0) > 0
  );
}

function isActive(value: unknown): value is Active {
  if (typeof value !== 'object' || value === null) return false;
  const active = value as Partial<Active>;
  return (
    typeof active.generation === 'string' &&
    (active.destination === undefined ||
      (typeof active.destination === 'string' && path.isAbsolute(active.destination))) &&
    Number.isSafeInteger(active.order) &&
    (active.order ?? 0) > 0
  );
}

function isRecordState(value: unknown): value is RecordState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<RecordState>;
  return (
    Array.isArray(record.pending) &&
    record.pending.every(isPending) &&
    (record.certainty === 'settled' ||
      record.certainty === 'unknown' ||
      record.certainty === 'foreign') &&
    Number.isSafeInteger(record.nextOrder) &&
    (record.nextOrder ?? -1) >= 0 &&
    (record.confirmedOrder === undefined || Number.isSafeInteger(record.confirmedOrder)) &&
    (record.daemonStartOrder === undefined || Number.isSafeInteger(record.daemonStartOrder)) &&
    (record.active === undefined || isActive(record.active))
  );
}

function invalidRecord(cause?: unknown): never {
  throw new AppError(
    'COMMAND_FAILED',
    'Remote capture destination record is invalid',
    { reason: CAPTURE_IDENTITY_REASONS.recordInvalid.reason },
    cause,
  );
}

function writeRecord(file: string, record: RecordState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  publishFileSync({ destination: file, contents: `${JSON.stringify(record)}\n`, mode: 0o600 });
}

function settleRecord(file: string, record: RecordState): void {
  if (!record.active && record.pending.length === 0 && record.certainty === 'settled')
    fs.rmSync(file, { force: true });
  else writeRecord(file, record);
}

function hasUnconfirmedStart(record: RecordState): boolean {
  const confirmedOrder = record.confirmedOrder ?? record.active?.order ?? 0;
  return record.pending.some((pending) => pending.order > confirmedOrder);
}

function refusalDetails(response: DaemonResponse | undefined, failure: unknown) {
  if (response?.ok === false) return response.error.details;
  return failure instanceof AppError ? failure.details : undefined;
}

function confirmedStartCapture(
  response: Extract<DaemonResponse, { ok: true }>,
  generation: string,
  destination: string | undefined,
  order: number,
): Active | undefined {
  if (response.data?.clientCaptureId !== generation) return undefined;
  return {
    generation,
    ...(typeof destination === 'string' && path.isAbsolute(destination) ? { destination } : {}),
    order,
  };
}

function recordConfirmedStart(
  record: RecordState,
  active: Active,
  confirmedOrder: number,
  reportedOrder: unknown,
): RecordState {
  const daemonStartOrder =
    typeof reportedOrder === 'number' && Number.isSafeInteger(reportedOrder)
      ? reportedOrder
      : undefined;
  if (
    daemonStartOrder !== undefined && record.daemonStartOrder !== undefined
      ? daemonStartOrder <= record.daemonStartOrder
      : active.order < confirmedOrder
  )
    return record;
  const latestConfirmedOrder = Math.max(confirmedOrder, active.order);
  return {
    ...record,
    active,
    // Older live reservations can arrive at the daemon after this start has stopped.
    pending: record.pending.filter(
      (candidate) =>
        candidate.order > latestConfirmedOrder ||
        (candidate.pid !== undefined && isProcessAlive(candidate.pid)),
    ),
    certainty: 'settled',
    confirmedOrder: latestConfirmedOrder,
    daemonStartOrder,
  };
}

function recordAfterStart(
  current: RecordState,
  response: DaemonResponse | undefined,
  failure: unknown,
  generation: string,
  destination: string | undefined,
  order: number,
): RecordState {
  const pending = current.pending.filter((candidate) => candidate.generation !== generation);
  const next = { ...current, pending };
  const confirmedOrder = current.confirmedOrder ?? current.active?.order ?? 0;
  const uncertain = current.certainty === 'foreign' ? 'foreign' : 'unknown';
  if (response?.ok === true) {
    const active = confirmedStartCapture(response, generation, destination, order);
    if (!active)
      return order < confirmedOrder ? next : { ...next, active: undefined, certainty: uncertain };
    return recordConfirmedStart(next, active, confirmedOrder, response.data?.captureStartOrder);
  }
  if (order < confirmedOrder) return next;
  const details = refusalDetails(response, failure);
  if (details?.reason !== CAPTURE_IDENTITY_REASONS.alreadyActive.reason)
    return { ...next, certainty: uncertain };
  const clientCaptureId = details.clientCaptureId;
  if (current.active && clientCaptureId === current.active.generation) return next;
  const foreign =
    current.certainty === 'settled' &&
    typeof clientCaptureId === 'string' &&
    !pending.some((candidate) => candidate.generation === clientCaptureId) &&
    clientCaptureId !== generation;
  return { ...next, active: undefined, certainty: foreign ? 'foreign' : uncertain };
}

async function withRecordLock<T>(
  file: string,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const { pid, startTime } = readCurrentOwnerIdentity();
  return await withProcessLock({
    acquire: () =>
      acquireProcessLock({
        lockDirPath: `${file}.lock`,
        owner: { pid, startTime, acquiredAtMs: Date.now() },
        timeoutMs: 30_000,
        description: 'remote capture destination',
        signal,
      }),
    task,
  });
}

/** Persists caller-authored start paths and replays them into later pathless stops. */
export async function sendRemoteCapture(
  baseUrl: string,
  req: DaemonWireRequest,
  stateDir: string,
  send: Send,
  signal?: AbortSignal,
): Promise<DaemonResponse> {
  const capture = captureOf(req);
  if (!capture) return await sendWithoutCapture(baseUrl, req, stateDir, send, signal);
  const file = recordFile(stateDir, baseUrl, req, capture.family);
  return capture.action === 'stop'
    ? await sendCaptureStop(file, req, send, signal)
    : await sendCaptureStart(file, req, send, signal);
}

async function sendWithoutCapture(
  baseUrl: string,
  req: DaemonWireRequest,
  stateDir: string,
  send: Send,
  signal?: AbortSignal,
): Promise<DaemonResponse> {
  const closedRecords =
    req.command === 'close'
      ? await snapshotSessionCaptures(baseUrl, req, stateDir, signal)
      : undefined;
  const response = await send(req);
  if (response.ok && closedRecords) await retireClosedSessionCaptures(closedRecords);
  return response;
}

async function sendCaptureStop(
  file: string,
  req: DaemonWireRequest,
  send: Send,
  signal?: AbortSignal,
): Promise<DaemonResponse> {
  const hasExplicitPath = typeof req.meta?.clientArtifactPaths?.outPath === 'string';
  const { active, foreignBeforeStop } = await withRecordLock(
    file,
    async () => {
      const current = readRecord(file);
      if (current?.certainty === 'foreign' && !hasExplicitPath)
        throw new AppError('INVALID_ARGS', 'Remote capture identity changed', {
          reason: CAPTURE_IDENTITY_REASONS.mismatch.reason,
        });
      return {
        active:
          current?.certainty === 'settled' && !hasUnconfirmedStart(current)
            ? current.active
            : undefined,
        foreignBeforeStop: current?.certainty === 'foreign' ? JSON.stringify(current) : undefined,
      };
    },
    signal,
  );
  const sent =
    hasExplicitPath || !active
      ? { ...req }
      : { ...req, meta: { ...req.meta, captureId: active.generation } };
  stopRecords.set(sent, { file, generation: active?.generation, foreignBeforeStop });
  let response: DaemonResponse;
  try {
    response = await send(sent);
  } catch (error) {
    if (
      active &&
      refusalDetails(undefined, error)?.reason === CAPTURE_IDENTITY_REASONS.mismatch.reason
    )
      await settleCaptureStop(sent);
    throw error;
  }
  if (!active && response.ok) await settleCaptureStop(sent, response);
  if (
    active &&
    refusalDetails(response, undefined)?.reason === CAPTURE_IDENTITY_REASONS.mismatch.reason
  )
    await settleCaptureStop(sent);
  return response;
}

async function sendCaptureStart(
  file: string,
  req: DaemonWireRequest,
  send: Send,
  signal?: AbortSignal,
): Promise<DaemonResponse> {
  const generation = crypto.randomUUID();
  const order = await withRecordLock(
    file,
    async () => {
      const current = readRecord(file);
      const nextOrder = (current?.nextOrder ?? 0) + 1;
      writeRecord(file, {
        ...(current?.active ? { active: current.active } : {}),
        confirmedOrder: current?.confirmedOrder,
        daemonStartOrder: current?.daemonStartOrder,
        pending: [...(current?.pending ?? []), { generation, order: nextOrder, pid: process.pid }],
        certainty: current?.certainty ?? 'settled',
        nextOrder,
      });
      return nextOrder;
    },
    signal,
  );
  let response: DaemonResponse | undefined;
  let failure: unknown;
  let threw = false;
  try {
    response = await send({ ...req, meta: { ...req.meta, captureId: generation } });
  } catch (error) {
    threw = true;
    failure = error;
  }
  const destination = req.meta?.clientArtifactPaths?.outPath;
  const settle = withRecordLock(file, async () => {
    const current = readRecord(file);
    if (!current?.pending.some((pending) => pending.generation === generation)) return;
    settleRecord(
      file,
      recordAfterStart(current, response, failure, generation, destination, order),
    );
  });
  if (isRequestCanceledDetails(refusalDetails(undefined, failure))) {
    // The pending generation already prevents reuse while canceled work settles.
    void settle.catch(() => undefined);
    throw failure;
  }
  await settle;
  if (threw) throw failure;
  if (!response) throw new TypeError('Capture start settled without a response');
  return response;
}

/** Retire the stopped capture and recover its destination only from the same confirmed record. */
export async function settleCaptureStop(
  req: DaemonWireRequest,
  response?: Extract<DaemonResponse, { ok: true }>,
): Promise<DaemonWireRequest> {
  const owned = stopRecords.get(req);
  if (!owned) return req;
  stopRecords.delete(req);
  const confirmedId = response?.data?.clientCaptureId;
  if (!owned.generation && typeof confirmedId !== 'string' && !owned.foreignBeforeStop) return req;
  const destination = await withRecordLock(owned.file, async () => {
    const current = readRecord(owned.file);
    if (!current) return undefined;
    const active = current.active;
    const retireActive =
      active && (active.generation === owned.generation || active.generation === confirmedId);
    const pending = current.pending.filter((candidate) => candidate.generation !== confirmedId);
    const clearForeign =
      response &&
      current.certainty === 'foreign' &&
      owned.foreignBeforeStop === JSON.stringify(current);
    if (retireActive || pending.length !== current.pending.length || clearForeign) {
      settleRecord(owned.file, {
        ...current,
        active: retireActive ? undefined : active,
        pending,
        certainty: clearForeign ? 'settled' : current.certainty,
      });
    }
    return active &&
      active.generation === owned.generation &&
      confirmedId === owned.generation &&
      !hasUnconfirmedStart(current) &&
      current.certainty === 'settled' &&
      typeof req.meta?.clientArtifactPaths?.outPath !== 'string'
      ? active.destination
      : undefined;
  });
  if (!destination) return req;
  return {
    ...req,
    meta: {
      ...req.meta,
      clientArtifactPaths: { ...req.meta?.clientArtifactPaths, outPath: destination },
    },
  };
}

async function snapshotSessionCaptures(
  baseUrl: string,
  req: DaemonWireRequest,
  stateDir: string,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const dir = sessionRecordDir(stateDir, baseUrl, req);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((entry) => entry.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  const records = new Map<string, string>();
  for (const entry of entries) {
    const file = path.join(dir, entry);
    await withRecordLock(
      file,
      async () => {
        const current = readRecord(file);
        if (current) records.set(file, JSON.stringify(current));
      },
      signal,
    );
  }
  return records;
}

async function retireClosedSessionCaptures(records: ReadonlyMap<string, string>): Promise<void> {
  for (const [file, beforeClose] of records) {
    await withRecordLock(file, async () => {
      const current = readRecord(file);
      if (current && JSON.stringify(current) === beforeClose) fs.rmSync(file, { force: true });
    });
  }
}
