import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DaemonWireRequest } from '@agent-device/contracts/command';
import { leaseScopeFromRequest } from '@agent-device/contracts/lease-scope';
import { parsePerfRuntimeRequest } from '@agent-device/capture-kit/perf-runtime-plan';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { acquireProcessLock, publishFileSync, withProcessLock } from '@agent-device/host-kit/file';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';

type Capture = { action: 'start' | 'stop'; family: string };
type Active = { state: 'active'; generation: string; destination: string };
type Pending = { state: 'pending'; generation: string };
type RecordState = Active | Pending;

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

function recordFile(
  stateDir: string,
  baseUrl: string,
  req: DaemonWireRequest,
  family: string,
): string {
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
        family,
      ]),
    )
    .digest('hex');
  return path.join(stateDir, 'remote-connections', 'capture-destinations', `${key}.json`);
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
  if (typeof record.generation !== 'string') return undefined;
  if (record.state === 'active') {
    return typeof record.destination === 'string' && path.isAbsolute(record.destination)
      ? { state: 'active', generation: record.generation, destination: record.destination }
      : undefined;
  }
  if (record.state !== 'pending') return undefined;
  return { state: 'pending', generation: record.generation };
}

function writeRecord(file: string, record: RecordState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  publishFileSync({ destination: file, contents: `${JSON.stringify(record)}\n`, mode: 0o600 });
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
  if (!capture) return await send(req);
  const file = recordFile(stateDir, baseUrl, req, capture.family);
  if (capture.action === 'stop') {
    const active = await withRecordLock(file, async () => {
      const current = readRecord(file);
      return current?.state === 'active' ? current : undefined;
    });
    if (!active) return await send(req);
    const hasExplicitPath = typeof req.meta?.clientArtifactPaths?.outPath === 'string';
    const sent = hasExplicitPath
      ? req
      : {
          ...req,
          meta: {
            ...req.meta,
            clientArtifactPaths: { ...req.meta?.clientArtifactPaths, outPath: active.destination },
          },
        };
    stopGenerations.set(sent, { file, generation: active.generation });
    return await send(sent);
  }

  const generation = crypto.randomUUID();
  await withRecordLock(file, async () => {
    writeRecord(file, { state: 'pending', generation });
  });
  const response = await send(req);
  if (!response.ok) return response;
  const destination = req.meta?.clientArtifactPaths?.outPath;
  await withRecordLock(file, async () => {
    const current = readRecord(file);
    if (current?.state !== 'pending' || current.generation !== generation) return;
    if (typeof destination === 'string' && path.isAbsolute(destination)) {
      writeRecord(file, { state: 'active', generation, destination });
    } else {
      fs.rmSync(file, { force: true });
    }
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
    if (current?.state === 'active' && current.generation === owned.generation) {
      fs.rmSync(owned.file, { force: true });
    }
  });
}
