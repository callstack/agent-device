import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import { leaseScopeFromRequest } from '@agent-device/contracts/lease-scope';
import { parsePerfRuntimeRequest } from '@agent-device/capture-kit/perf-runtime-plan';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { CAPTURE_IDENTITY_REASONS } from '@agent-device/kernel/errors';
import { acquireProcessLock, publishFileSync, withProcessLock } from '@agent-device/host-kit/file';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';

type Capture = { action: 'start' | 'stop'; family: string };
type Active = { generation: string; destination: string };
type RecordState = { active?: Active; pending: string[] };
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
  if (!Array.isArray(record.pending) || !record.pending.every((id) => typeof id === 'string'))
    return undefined;
  const active = record.active;
  if (
    active !== undefined &&
    (typeof active.generation !== 'string' ||
      typeof active.destination !== 'string' ||
      !path.isAbsolute(active.destination))
  )
    return undefined;
  return { ...(active ? { active } : {}), pending: record.pending };
}

function writeRecord(file: string, record: RecordState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  publishFileSync({ destination: file, contents: `${JSON.stringify(record)}\n`, mode: 0o600 });
}

function settleRecord(file: string, record: RecordState): void {
  if (!record.active && record.pending.length === 0) fs.rmSync(file, { force: true });
  else writeRecord(file, record);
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
  send: (req: DaemonWireRequest) => Promise<DaemonResponse>,
): Promise<DaemonResponse> {
  const capture = captureOf(req);
  if (!capture) {
    const response = await send(req);
    if (response.ok && req.command === 'close')
      await retireClosedSessionCaptures(baseUrl, req, stateDir);
    return response;
  }
  const file = recordFile(stateDir, baseUrl, req, capture.family);
  if (capture.action === 'stop') {
    const active = await withRecordLock(file, async () => {
      const current = readRecord(file);
      return current?.pending.length === 0 ? current.active : undefined;
    });
    if (!active) return await send(req);
    const hasExplicitPath = typeof req.meta?.clientArtifactPaths?.outPath === 'string';
    const sent = hasExplicitPath
      ? req
      : { ...req, meta: { ...req.meta, captureId: active.generation } };
    stopGenerations.set(sent, { file, generation: active.generation });
    const response = await send(sent);
    if (!response.ok && response.error.details?.reason === CAPTURE_IDENTITY_REASONS.mismatch.reason)
      await retireSuccessfulCaptureStop(sent);
    return response;
  }

  const generation = crypto.randomUUID();
  await withRecordLock(file, async () => {
    const current = readRecord(file);
    writeRecord(file, {
      ...(current?.active ? { active: current.active } : {}),
      pending: [...(current?.pending ?? []), generation],
    });
  });
  const response = await send({ ...req, meta: { ...req.meta, captureId: generation } });
  if (
    !response.ok &&
    response.error.details?.reason !== CAPTURE_IDENTITY_REASONS.alreadyActive.reason
  )
    return response;
  const destination = req.meta?.clientArtifactPaths?.outPath;
  await withRecordLock(file, async () => {
    const current = readRecord(file);
    if (!current?.pending.includes(generation)) return;
    const pending = current.pending.filter((id) => id !== generation);
    const active = response.ok
      ? response.data?.clientCaptureId === generation &&
        typeof destination === 'string' &&
        path.isAbsolute(destination)
        ? { generation, destination }
        : undefined
      : response.error.details?.clientCaptureId === current.active?.generation
        ? current.active
        : undefined;
    settleRecord(file, { ...(active ? { active } : {}), pending });
  });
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
      settleRecord(owned.file, { pending: current.pending });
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
    return current?.pending.length === 0 && current.active?.generation === owned.generation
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

/** A successful full close ends all captures attached to this session address. */
export async function retireClosedSessionCaptures(
  baseUrl: string,
  req: DaemonWireRequest,
  stateDir: string,
): Promise<void> {
  if (req.command !== 'close') return;
  const dir = sessionRecordDir(stateDir, baseUrl, req);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((entry) => entry.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry);
    await withRecordLock(file, async () => fs.rmSync(file, { force: true }));
  }
}
