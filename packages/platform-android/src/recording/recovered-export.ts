import path from 'node:path';
import type { JsonObject } from '@agent-device/contracts/client';
import type {
  DurableCaptureProgress,
  FinishOutcome,
} from '@agent-device/contracts/durable-resource';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type {
  ScreenRecordingCompletion,
  ScreenRecordingLiveSnapshot,
} from '@agent-device/contracts/screen-recording-runtime';
import { AppError, DURABLE_RESOURCE_REASONS } from '@agent-device/kernel/errors';
import {
  collectedRecordingPath,
  readStopCheckpoints,
  stopAndExportScreenRecording,
  writeStopCheckpoint,
} from '@agent-device/capture-kit/recording-stop-sequence';
import { chunkPathAt } from '@agent-device/capture-kit/recording-output-path';
import { PLAYABLE_PULL_ATTEMPTS, PLAYABLE_PULL_INTERVAL_MS, stopChunk } from './chunks.ts';
import {
  COLLECTED_CHUNKS_KEY,
  collectedChunkCount,
  discardCollectedChunks,
  exportCollectedChunks,
  recordCompletionAndDisposeChunks,
} from './finalize.ts';
import type { NativeChunk, NativeManifest } from './manifest.ts';

type Transport = Awaited<ReturnType<PlatformRuntimeHost['screenRecording']['android']['resolve']>>;

export const RECOVERED_COLLECTED_PATH_KEY = 'androidRecoveredCollectedPath';
const CHUNK_VERDICTS_KEY = 'androidRecoveredChunks';
const EXPORT_PATH_KEY = 'androidRecoveredExportPath';
const COMMITTED_CHUNKS_KEY = 'androidRecoveredCommittedChunks';
/** A recovered pull whose host copy stops growing for this long counts as a failed attempt. */
const PULL_STALL_MS = 30_000;
const PULL_POLL_MS = 5_000;
/** The hard cap on one recovered pull, however steadily it grows. A live stop keeps no bound. */
const PULL_CAP_MS = 30 * 60_000;
const MAX_SIBLINGS = 99;
const ENDED_WARNING =
  'Android adb screenrecord had already ended when this recording was recovered, after the daemon ' +
  'that owned it or the device boot it ran on ended. The video stops where the recorder stopped.';

/** What one committed chunk became: part of the export, a kept file that does not play, or gone. */
type ChunkVerdict =
  | Readonly<{ index: number; verdict: 'collected' | 'absent' }>
  | Readonly<{ index: number; verdict: 'unplayable'; path: string }>;

/**
 * The export of a recording whose daemon is gone (ADR 0024 2.5): its recorders are stopped, then each
 * chunk is pulled and journaled. With nothing to export it answers `transport-not-reattachable`.
 */
export async function finishRecoveredRecording(
  params: Readonly<{
    host: PlatformRuntimeHost;
    transport: Transport;
    evidence: NativeManifest;
    manifestPath: string;
    recording: ScreenRecordingLiveSnapshot;
    sessionId: string;
    progress?: DurableCaptureProgress;
    signal?: AbortSignal;
    /** Host files this attempt pulled and has not journaled; the caller removes them on failure. */
    unjournaled: Set<string>;
  }>,
): Promise<FinishOutcome<ScreenRecordingCompletion>> {
  const { host, transport, evidence, progress } = params;
  const journal: JsonObject = { ...progress?.learned };
  const record = (fact: JsonObject) => {
    Object.assign(journal, fact);
    progress?.record(fact);
  };
  const pending = evidence.pendingRemotePath;
  await stopRecorders(params, journal, record);
  const verdicts = await collectChunks(params, journal, record);
  const collectedPath = journal[RECOVERED_COLLECTED_PATH_KEY] as string;
  const kept = verdicts.flatMap((verdict) =>
    verdict.verdict === 'unplayable' ? [verdict.path] : [],
  );
  const count = countCollected(verdicts);
  if (count === 0) throw nothingToExport(kept);
  const recording = await recoveredExport(host, params, journal, record, count);
  const outcome = await stopAndExportScreenRecording({
    snapshot: recording,
    progress: { learned: journal, record },
    steps: {
      stop: async () => {
        throw new Error('Android recovered recording reached its export without a stop');
      },
      collect: async () => {},
      finalize: async ({ exportPath, stoppedAtMs: stopped }) => {
        const finalization = await exportCollectedChunks({
          host,
          count,
          recording,
          startedAtMs: evidence.startedAt,
          stoppedAtMs: stopped,
          collectedPath,
          exportPath,
          exclusive: true,
        });
        const keptWarning = kept.length
          ? `Chunks that do not play are kept beside the video: ${kept.join(', ')}.`
          : undefined;
        const warning = [finalization.warning, keptWarning].filter(Boolean).join(' ');
        return { ...finalization, ...(warning ? { warning } : {}) };
      },
      discard: () => discardCollectedChunks(host, collectedPath, count),
    },
  });
  return await recordCompletionAndDisposeChunks(
    {
      transport,
      evidence,
      manifestPath: params.manifestPath,
      ...(pending === undefined ? {} : { abandonedPaths: [pending] }),
    },
    outcome,
  );
}

type RecoveredParams = Parameters<typeof finishRecoveredRecording>[0];
type Journal = (fact: JsonObject) => void;

/** Stops every recorder and journals the stop when it is made, unless an earlier attempt did. */
async function stopRecorders(params: RecoveredParams, journal: JsonObject, record: Journal) {
  const { transport, evidence } = params;
  const stoppedAtMs = Date.now();
  if (evidence.pendingRemotePath !== undefined)
    await stopPendingWriters(transport, evidence.pendingRemotePath, params.signal);
  const stoppedAny = await stopChunkRecorders(transport, evidence.chunks);
  if (readStopCheckpoints(journal).observation !== undefined) return;
  record(
    writeStopCheckpoint({
      observation: stoppedAny
        ? { recorder: 'confirmed' }
        : { recorder: 'lost', why: 'owner-session-lost' },
      stoppedAtMs,
      ...(stoppedAny ? {} : { recorderWarning: ENDED_WARNING }),
    }),
  );
}

/** Pulls and journals every chunk not judged yet, resuming from what earlier attempts collected. */
async function collectChunks(
  params: RecoveredParams,
  journal: JsonObject,
  record: Journal,
): Promise<ChunkVerdict[]> {
  const { evidence } = params;
  const learned = readStopCheckpoints(journal);
  // A live stop that collected its chunks before its daemon died left them where it journaled.
  const liveCount = learned.collectedPath === undefined ? undefined : collectedChunkCount(journal);
  const collectedPath =
    readText(journal[RECOVERED_COLLECTED_PATH_KEY]) ??
    (liveCount === undefined ? undefined : learned.collectedPath) ??
    collectedRecordingPath(params.recording.outPath);
  record({
    [RECOVERED_COLLECTED_PATH_KEY]: collectedPath,
    [COMMITTED_CHUNKS_KEY]: evidence.chunks.length,
  });
  const verdicts = readChunkVerdicts(journal);
  if (verdicts.length === 0 && liveCount !== undefined)
    for (let index = 1; index <= liveCount; index += 1)
      verdicts.push({ index, verdict: 'collected' });
  for (const [offset, chunk] of evidence.chunks.entries()) {
    if (verdicts.some(({ index }) => index === offset + 1)) continue;
    verdicts.push(
      await judgeChunk({
        ...params,
        chunk,
        index: offset + 1,
        target: chunkPathAt(collectedPath, countCollected(verdicts) + 1),
      }),
    );
    record({ [CHUNK_VERDICTS_KEY]: verdicts, [COLLECTED_CHUNKS_KEY]: countCollected(verdicts) });
    params.unjournaled.clear();
  }
  return verdicts;
}

async function stopPendingWriters(
  transport: Transport,
  pendingRemotePath: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const search = await transport.probeRunningWriters(pendingRemotePath, signal);
  if (!search.conclusive)
    throw new Error(`cannot list every recorder writing Android artifact: ${pendingRemotePath}`);
  for (const writer of search.writers) {
    await stopChunk(transport, {
      index: 0,
      remotePath: pendingRemotePath,
      remotePid: writer.pid,
      remoteStartTime: writer.startTime,
    });
  }
}

// Rotation commits a chunk before it stops the previous recorder, so any chunk can still write.
async function stopChunkRecorders(
  transport: Transport,
  chunks: readonly NativeChunk[],
): Promise<boolean> {
  let stoppedAny = false;
  for (const chunk of chunks) {
    const state = await transport.inspect({
      pid: chunk.remotePid,
      remotePath: chunk.remotePath,
      startTime: chunk.remoteStartTime,
    });
    if (state === 'uncertain')
      throw new Error(`Android screenrecord pid ${chunk.remotePid} could not be inspected`);
    if (state !== 'owned-alive') continue;
    await stopChunk(transport, chunk);
    stoppedAny = true;
  }
  return stoppedAny;
}

// A copy that does not play yet is pulled again, as a just-exited recorder finishes it in place. Only
// a copy rejected on every attempt is a verdict; a failed pull or a timed-out validator is not.
async function judgeChunk(
  params: Readonly<{
    host: PlatformRuntimeHost;
    transport: Transport;
    recording: ScreenRecordingLiveSnapshot;
    chunk: NativeChunk;
    index: number;
    target: string;
    signal?: AbortSignal;
    unjournaled: Set<string>;
  }>,
): Promise<ChunkVerdict> {
  const { host, transport, chunk, index, target } = params;
  if ((await transport.exists(chunk.remotePath)) === false) return { index, verdict: 'absent' };
  params.unjournaled.add(target);
  for (let attempt = 1; ; attempt += 1) {
    const pulled = await pullWithin(host, transport, chunk.remotePath, target, params.signal);
    if (pulled?.exitCode === 0 && pulled.playable) return { index, verdict: 'collected' };
    if (attempt < PLAYABLE_PULL_ATTEMPTS) {
      await new Promise<void>((resolve) => setTimeout(resolve, PLAYABLE_PULL_INTERVAL_MS));
      continue;
    }
    if (!pulled || pulled.exitCode !== 0 || pulled.playabilityUnknown)
      throw new Error(`Android recording chunk could not be read: ${chunk.remotePath}`);
    const outPath = params.recording.outPath;
    const label = `unplayable-${index}`;
    const kept = await unclaimedPath(host, siblingPath(outPath, label, 1), 1, (number) =>
      siblingPath(outPath, label, number + 1),
    );
    await host.screenRecording.outputs.copy({ from: target, to: kept, exclusive: true });
    await host.screenRecording.outputs.remove(target);
    return { index, verdict: 'unplayable', path: kept };
  }
}

// One pull, or `undefined` when its host copy stopped growing or it ran past the cap.
async function pullWithin(
  host: PlatformRuntimeHost,
  transport: Transport,
  remotePath: string,
  outputPath: string,
  signal: AbortSignal | undefined,
) {
  signal?.throwIfAborted();
  const deadline = new AbortController();
  const startedAtMs = Date.now();
  let grewAtMs = startedAtMs;
  let size: number | undefined;
  const watch = setInterval(() => {
    void host.screenRecording.outputs.size(outputPath).then((now) => {
      const at = Date.now();
      if (now !== undefined && now !== size) [size, grewAtMs] = [now, at];
      if (at - grewAtMs >= PULL_STALL_MS || at - startedAtMs >= PULL_CAP_MS) deadline.abort();
    });
  }, PULL_POLL_MS);
  try {
    return await transport.pullPlayable(
      { remotePath, outputPath },
      signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
    );
  } catch (error) {
    if (signal?.aborted || !deadline.signal.aborted) throw error;
    return undefined;
  } finally {
    clearInterval(watch);
  }
}

function nothingToExport(kept: readonly string[]): AppError {
  return new AppError('COMMAND_FAILED', 'Android recording left no playable chunk to export.', {
    reason: DURABLE_RESOURCE_REASONS.transportNotReattachable.reason,
    keptPaths: [...kept],
  });
}

function readChunkVerdicts(metadata: JsonObject | undefined): ChunkVerdict[] {
  const stored = metadata?.[CHUNK_VERDICTS_KEY];
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((entry): ChunkVerdict[] => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [];
    const { index, verdict, path: keptPath } = entry as Record<string, unknown>;
    if (typeof index !== 'number' || !Number.isSafeInteger(index)) return [];
    if (verdict === 'collected' || verdict === 'absent') return [{ index, verdict }];
    return verdict === 'unplayable' && typeof keptPath === 'string'
      ? [{ index, verdict, path: keptPath }]
      : [];
  });
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function countCollected(verdicts: readonly ChunkVerdict[]): number {
  return verdicts.filter(({ verdict }) => verdict === 'collected').length;
}

async function unclaimedPath(
  host: PlatformRuntimeHost,
  base: string,
  count: number,
  candidate: (attempt: number) => string,
): Promise<string> {
  for (let attempt = 0; attempt <= MAX_SIBLINGS; attempt += 1) {
    const choice = attempt === 0 ? base : candidate(attempt);
    let taken = false;
    for (let index = 1; index <= count && !taken; index += 1) {
      taken = await host.screenRecording.outputs.exists(chunkPathAt(choice, index));
    }
    if (!taken) return choice;
  }
  throw new Error(`every recovered recording path beside ${base} is taken`);
}

// An export long after `record start` leaves a file at its path in place and takes a sibling. The
// path is journaled before the copy, so a retry replaces its own partial file there and no other.
async function recoveredExport(
  host: PlatformRuntimeHost,
  params: Readonly<{ recording: ScreenRecordingLiveSnapshot; sessionId: string }>,
  journal: JsonObject,
  record: (fact: JsonObject) => void,
  count: number,
): Promise<ScreenRecordingLiveSnapshot> {
  const { recording } = params;
  const learned = readStopCheckpoints(journal);
  let outPath = learned.finalization === undefined ? readText(journal[EXPORT_PATH_KEY]) : undefined;
  if (outPath !== undefined)
    for (let index = 1; index <= count; index += 1)
      await host.screenRecording.outputs.remove(chunkPathAt(outPath, index));
  outPath ??=
    learned.finalization === undefined
      ? await unclaimedPath(host, recording.outPath, count, (attempt) =>
          siblingPath(
            recording.outPath,
            `recovered-${params.sessionId.replaceAll(/[^\w.-]/g, '_')}`,
            attempt,
          ),
        )
      : (learned.exportPath ?? recording.outPath);
  record({ [EXPORT_PATH_KEY]: outPath });
  if (outPath === recording.outPath) return recording;
  const { clientOutPath: _notThisPath, ...rest } = recording;
  return { ...rest, outPath };
}

function siblingPath(outPath: string, label: string, attempt: number): string {
  const parsed = path.parse(outPath);
  const suffix = attempt <= 1 ? '' : `-${attempt}`;
  return path.join(parsed.dir, `${parsed.name}.${label}${suffix}${parsed.ext || '.mp4'}`);
}

/**
 * Finishes a recording from the copy collected on the host, once its device boot ended: nothing is
 * collected again, and chunks that were never collected are named as missing from the video.
 */
export async function finishFromCollectedCopy(
  params: Readonly<{
    host: PlatformRuntimeHost;
    recording: ScreenRecordingLiveSnapshot;
    sessionId: string;
    startedAtMs: number;
    collectedPath: string;
    count: number;
    progress?: DurableCaptureProgress;
  }>,
): Promise<FinishOutcome<ScreenRecordingCompletion>> {
  const { host, startedAtMs, collectedPath, count, progress } = params;
  const journal: JsonObject = { ...progress?.learned };
  const record = (fact: JsonObject) => {
    Object.assign(journal, fact);
    progress?.record(fact);
  };
  const recording = await recoveredExport(host, params, journal, record, count);
  const committed = journal[COMMITTED_CHUNKS_KEY];
  const missing =
    typeof committed === 'number' && committed > count
      ? `The device boot ended before ${count + 1 === committed ? `chunk ${committed} was` : `chunks ${count + 1} to ${committed} were`} collected, so the video lacks it.`
      : undefined;
  return await stopAndExportScreenRecording({
    snapshot: recording,
    progress: { learned: journal, record },
    steps: {
      stop: async () => ({ observation: { recorder: 'lost', why: 'owner-session-lost' } }),
      // The copy is already on the host, however far an earlier attempt got.
      collect: async () => {},
      finalize: async ({ exportPath, stoppedAtMs }) => {
        const { nativePathDisposition: _owedNothing, ...finalization } =
          await exportCollectedChunks({
            host,
            count,
            recording,
            startedAtMs,
            stoppedAtMs,
            collectedPath,
            exportPath,
            exclusive: true,
          });
        const warning = [finalization.warning, missing].filter(Boolean).join(' ');
        return { ...finalization, ...(warning ? { warning } : {}) };
      },
      discard: () => discardCollectedChunks(host, collectedPath, count),
    },
  });
}
