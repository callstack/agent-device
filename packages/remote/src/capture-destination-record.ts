import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import { leaseScopeFromRequest } from '@agent-device/contracts/lease-scope';
import { parsePerfRuntimeRequest } from '@agent-device/capture-kit/perf-runtime-plan';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { AppError, CAPTURE_IDENTITY_REASONS } from '@agent-device/kernel/errors';
import { acquireProcessLock, publishFileSync, withProcessLock } from '@agent-device/host-kit/file';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';

type Capture = { action: 'start' | 'stop'; family: string };
type Send = (req: DaemonWireRequest) => Promise<DaemonResponse>;
type Active = { generation: string; destination?: string; order: number };
type Pending = { generation: string; order: number };
type CaptureCertainty = 'settled' | 'unknown' | 'foreign';
type RecordState = {
  active?: Active;
  pending: Pending[];
  certainty: CaptureCertainty;
  nextOrder: number;
};
const stopGenerations = new WeakMap<DaemonWireRequest, { file: string; generation: string }>();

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
  const key = crypto
    .createHash('sha256')
    .update(
      JSON.stringify([
        baseUrl.replace(/\/+$/, ''),
        scope.tenantId ?? null,
        scope.runId ?? null,
        scope.leaseId ?? null,
        req.session ?? null,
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

function activeAfterStart(
  current: RecordState,
  response: DaemonResponse | undefined,
  failure: unknown,
  generation: string,
  destination: string | undefined,
  order: number,
): Active | undefined {
  const active = current.active;
  if (order < (active?.order ?? 0)) return active;
  if (response?.ok === true) return confirmedStartCapture(response, generation, destination, order);
  const details = refusalDetails(response, failure);
  if (details?.reason === CAPTURE_IDENTITY_REASONS.alreadyActive.reason)
    return details.clientCaptureId === active?.generation ? active : undefined;
  return active;
}

function recordAfterStart(
  current: RecordState,
  response: DaemonResponse | undefined,
  failure: unknown,
  generation: string,
  destination: string | undefined,
  order: number,
): RecordState {
  const active = activeAfterStart(current, response, failure, generation, destination, order);
  return {
    ...(active ? { active } : {}),
    pending: current.pending.filter((candidate) => candidate.generation !== generation),
    certainty: certaintyAfterStart(current, response, failure, generation, order),
    nextOrder: current.nextOrder,
  };
}

function certaintyAfterStart(
  current: RecordState,
  response: DaemonResponse | undefined,
  failure: unknown,
  generation: string,
  order: number,
): CaptureCertainty {
  if (order < (current.active?.order ?? 0)) return current.certainty;
  if (response?.ok === true && response.data?.clientCaptureId === generation) return 'settled';
  const details = refusalDetails(response, failure);
  if (details?.reason === CAPTURE_IDENTITY_REASONS.alreadyActive.reason)
    return certaintyAfterAlreadyActive(current, details.clientCaptureId);
  return current.certainty === 'foreign' ? 'foreign' : 'unknown';
}

function certaintyAfterAlreadyActive(
  current: RecordState,
  clientCaptureId: unknown,
): CaptureCertainty {
  if (current.active && clientCaptureId === current.active.generation) return current.certainty;
  if (current.pending.some((pending) => pending.generation === clientCaptureId))
    return current.certainty === 'foreign' ? 'foreign' : 'unknown';
  if (current.certainty === 'settled' && typeof clientCaptureId === 'string') return 'foreign';
  return current.certainty === 'foreign' ? 'foreign' : 'unknown';
}

async function withRecordLock<T>(file: string, task: () => Promise<T>): Promise<T> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const { pid, startTime } = readCurrentOwnerIdentity();
  return await withProcessLock({
    acquire: () =>
      acquireProcessLock({
        lockDirPath: `${file}.lock`,
        owner: { pid, startTime, acquiredAtMs: Date.now() },
        timeoutMs: 30_000,
        description: 'remote capture destination',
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
): Promise<DaemonResponse> {
  const capture = captureOf(req);
  if (!capture) return await sendWithoutCapture(baseUrl, req, stateDir, send);
  const file = recordFile(stateDir, baseUrl, req, capture.family);
  return capture.action === 'stop'
    ? await sendCaptureStop(file, req, send)
    : await sendCaptureStart(file, req, send);
}

async function sendWithoutCapture(
  baseUrl: string,
  req: DaemonWireRequest,
  stateDir: string,
  send: Send,
): Promise<DaemonResponse> {
  const closedRecords =
    req.command === 'close' ? await snapshotSessionCaptures(baseUrl, req, stateDir) : undefined;
  const response = await send(req);
  if (response.ok && closedRecords) await retireClosedSessionCaptures(closedRecords);
  return response;
}

async function sendCaptureStop(
  file: string,
  req: DaemonWireRequest,
  send: Send,
): Promise<DaemonResponse> {
  const hasExplicitPath = typeof req.meta?.clientArtifactPaths?.outPath === 'string';
  const { active, foreignBeforeStop } = await withRecordLock(file, async () => {
    const current = readRecord(file);
    if (current?.certainty === 'foreign' && !hasExplicitPath)
      throw new AppError('INVALID_ARGS', 'Remote capture identity changed', {
        reason: CAPTURE_IDENTITY_REASONS.mismatch.reason,
      });
    return {
      active:
        current?.pending.length === 0 && current.certainty === 'settled'
          ? current.active
          : undefined,
      foreignBeforeStop: current?.certainty === 'foreign' ? JSON.stringify(current) : undefined,
    };
  });
  if (!active) {
    const response = await send(req);
    if (response.ok && foreignBeforeStop) await clearForeignAfterStop(file, foreignBeforeStop);
    return response;
  }
  const sent = hasExplicitPath
    ? req
    : { ...req, meta: { ...req.meta, captureId: active.generation } };
  stopGenerations.set(sent, { file, generation: active.generation });
  let response: DaemonResponse;
  try {
    response = await send(sent);
  } catch (error) {
    if (refusalDetails(undefined, error)?.reason === CAPTURE_IDENTITY_REASONS.mismatch.reason)
      await retireSuccessfulCaptureStop(sent);
    throw error;
  }
  if (refusalDetails(response, undefined)?.reason === CAPTURE_IDENTITY_REASONS.mismatch.reason)
    await retireSuccessfulCaptureStop(sent);
  return response;
}

async function clearForeignAfterStop(file: string, beforeStop: string): Promise<void> {
  await withRecordLock(file, async () => {
    const current = readRecord(file);
    if (current?.certainty === 'foreign' && JSON.stringify(current) === beforeStop)
      settleRecord(file, { ...current, certainty: 'settled' });
  });
}

async function sendCaptureStart(
  file: string,
  req: DaemonWireRequest,
  send: Send,
): Promise<DaemonResponse> {
  const generation = crypto.randomUUID();
  const order = await withRecordLock(file, async () => {
    const current = readRecord(file);
    const nextOrder = (current?.nextOrder ?? 0) + 1;
    writeRecord(file, {
      ...(current?.active ? { active: current.active } : {}),
      pending: [...(current?.pending ?? []), { generation, order: nextOrder }],
      certainty: current?.certainty ?? 'settled',
      nextOrder,
    });
    return nextOrder;
  });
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
  await withRecordLock(file, async () => {
    const current = readRecord(file);
    if (!current?.pending.some((pending) => pending.generation === generation)) return;
    settleRecord(
      file,
      recordAfterStart(current, response, failure, generation, destination, order),
    );
  });
  if (threw) throw failure;
  if (!response) throw new TypeError('Capture start settled without a response');
  return response;
}

/** A successful daemon stop retires its generation before artifact download can fail. */
export async function retireSuccessfulCaptureStop(req: DaemonWireRequest): Promise<void> {
  const owned = stopGenerations.get(req);
  if (!owned) return;
  stopGenerations.delete(req);
  await withRecordLock(owned.file, async () => {
    const current = readRecord(owned.file);
    if (current?.active?.generation === owned.generation)
      settleRecord(owned.file, {
        pending: current.pending,
        certainty: current.certainty,
        nextOrder: current.nextOrder,
      });
  });
}

/** A response can use a saved path only when it confirms this client's live capture identity. */
export async function confirmedCaptureStopRequest(
  req: DaemonWireRequest,
  response: Extract<DaemonResponse, { ok: true }>,
): Promise<DaemonWireRequest> {
  const owned = stopGenerations.get(req);
  if (!owned || response.data?.clientCaptureId !== owned.generation) return req;
  const active = await withRecordLock(owned.file, async () => {
    const current = readRecord(owned.file);
    return current?.pending.length === 0 &&
      current.certainty === 'settled' &&
      current.active?.generation === owned.generation
      ? current.active
      : undefined;
  });
  if (!active?.destination || typeof req.meta?.clientArtifactPaths?.outPath === 'string')
    return req;
  return {
    ...req,
    meta: {
      ...req.meta,
      clientArtifactPaths: { ...req.meta?.clientArtifactPaths, outPath: active.destination },
    },
  };
}

async function snapshotSessionCaptures(
  baseUrl: string,
  req: DaemonWireRequest,
  stateDir: string,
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
    await withRecordLock(file, async () => {
      const current = readRecord(file);
      if (current) records.set(file, JSON.stringify(current));
    });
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
