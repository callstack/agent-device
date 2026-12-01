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
type Active = { generation: string; destination: string; order: number };
type Pending = { generation: string; order: number };
type RecordState = { active?: Active; pending: Pending[]; uncertain: boolean; nextOrder: number };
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
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Partial<RecordState>;
  if (
    !Array.isArray(record.pending) ||
    !record.pending.every(
      (pending) =>
        typeof pending === 'object' &&
        pending !== null &&
        typeof pending.generation === 'string' &&
        Number.isSafeInteger(pending.order) &&
        pending.order > 0,
    ) ||
    typeof record.uncertain !== 'boolean' ||
    typeof record.nextOrder !== 'number' ||
    !Number.isSafeInteger(record.nextOrder) ||
    record.nextOrder < 0
  )
    return undefined;
  const active = record.active;
  if (
    active !== undefined &&
    (active === null ||
      typeof active.generation !== 'string' ||
      typeof active.destination !== 'string' ||
      !path.isAbsolute(active.destination) ||
      !Number.isSafeInteger(active.order) ||
      active.order < 1)
  )
    return undefined;
  return {
    ...(active ? { active } : {}),
    pending: record.pending,
    uncertain: record.uncertain,
    nextOrder: record.nextOrder,
  };
}

function writeRecord(file: string, record: RecordState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  publishFileSync({ destination: file, contents: `${JSON.stringify(record)}\n`, mode: 0o600 });
}

function settleRecord(file: string, record: RecordState): void {
  if (!record.active && record.pending.length === 0 && !record.uncertain)
    fs.rmSync(file, { force: true });
  else writeRecord(file, record);
}

function refusalDetails(response: DaemonResponse | undefined, failure: unknown) {
  if (response?.ok === false) return response.error.details;
  return failure instanceof AppError ? failure.details : undefined;
}

function confirmedStartDestination(
  response: Extract<DaemonResponse, { ok: true }>,
  generation: string,
  destination: string | undefined,
  order: number,
): Active | undefined {
  return response.data?.clientCaptureId === generation &&
    typeof destination === 'string' &&
    path.isAbsolute(destination)
    ? { generation, destination, order }
    : undefined;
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
  if (response?.ok === true)
    return confirmedStartDestination(response, generation, destination, order);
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
  const details = refusalDetails(response, failure);
  const confirmed = response?.ok === true && response.data?.clientCaptureId === generation;
  const olderThanActive = order < (current.active?.order ?? 0);
  return {
    ...(active ? { active } : {}),
    pending: current.pending.filter((candidate) => candidate.generation !== generation),
    uncertain: olderThanActive
      ? current.uncertain
      : confirmed
        ? false
        : current.uncertain || details?.reason !== CAPTURE_IDENTITY_REASONS.alreadyActive.reason,
    nextOrder: current.nextOrder,
  };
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
  const active = await withRecordLock(file, async () => {
    const current = readRecord(file);
    return current?.pending.length === 0 && !current.uncertain ? current.active : undefined;
  });
  if (!active) return await send(req);
  const hasExplicitPath = typeof req.meta?.clientArtifactPaths?.outPath === 'string';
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
      uncertain: current?.uncertain ?? false,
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
        uncertain: current.uncertain,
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
      !current.uncertain &&
      current.active?.generation === owned.generation
      ? current.active
      : undefined;
  });
  if (!active || typeof req.meta?.clientArtifactPaths?.outPath === 'string') return req;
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
