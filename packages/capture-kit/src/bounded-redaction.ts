import { Worker } from 'node:worker_threads';
import { resolveInternalEntryModulePath } from './internal-entry.ts';

/**
 * Host-configured redaction rules run on app-controlled text, and a valid but pathological
 * pattern can consume unbounded time on it. The writer's redaction runs in one long-lived
 * worker instead: the deadline terminates the worker and fails the batch, and the next call
 * respawns it, so a caller never shows text the rules did not finish protecting and the daemon
 * is never stalled by app-controlled text meeting a slow rule.
 */

/** Measured host rules finish in milliseconds; two seconds already delays the daemon far past one request. */
const REDACTION_DEADLINE_MS = 2_000;

const REDACTION_WORKER_ENTRYPOINT = 'app-log-redaction-worker';

/** One redaction job: `complete` runs the writer's whole-text segmentation, else the single chunk. */
export type BoundedRedactionJob = Readonly<{ text: string; complete: boolean }>;

/**
 * One job's redacted text and whether any rule matched it. `matched` holds when a rule matched
 * and its replacement equals the text, which comparing the texts cannot see.
 */
export type BoundedRedactionResult = Readonly<{ text: string; matched: boolean }>;

/** One batch the host sends: the jobs to redact, in order, under the host's rules. */
export type BoundedRedactionRequest = Readonly<{
  id: number;
  jobs: readonly BoundedRedactionJob[];
  patterns: readonly RegExp[];
}>;

/**
 * The worker's answer to one request: the batch's results, or the batch failed. Host and worker
 * share this one contract, so neither side resolves a second shape of the same answer.
 */
export type BoundedRedactionResponse =
  | Readonly<{ id: number; status: 'complete'; results: readonly BoundedRedactionResult[] }>
  | Readonly<{ id: number; status: 'failed' }>;

type PendingBatch = {
  resolve: (results: readonly BoundedRedactionResult[] | undefined) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * One worker generation: the thread and the batches awaiting it. A generation runs from spawn
 * until a failure retires it — absent to active on the first call, active back to absent on
 * failure — so an event arriving after the next generation took over changes nothing.
 */
type WorkerSession = {
  readonly worker: Worker;
  readonly pending: Map<number, PendingBatch>;
  nextJobId: number;
};

/** The active generation, or `null` while none runs. */
let session: WorkerSession | null = null;

/**
 * The app-log writer's own redaction over `jobs`, in order. `undefined` means the batch overran
 * the deadline or the worker failed: no result stands in for text the rules did not finish
 * redacting, and the next call respawns the worker.
 */
export async function redactAppLogTextsBounded(
  jobs: readonly BoundedRedactionJob[],
  patterns: readonly RegExp[],
  timeoutMs: number = REDACTION_DEADLINE_MS,
): Promise<readonly BoundedRedactionResult[] | undefined> {
  if (jobs.length === 0) return [];
  // No configured rules redact nothing; the text stands as it arrived without spawning.
  if (patterns.length === 0) return jobs.map((job) => ({ text: job.text, matched: false }));
  const active = startSession();
  // No worker can start: the batch fails closed rather than run unbounded, with nothing to retire.
  if (!active) return undefined;
  active.nextJobId += 1;
  const id = active.nextJobId;
  return new Promise<readonly BoundedRedactionResult[] | undefined>((resolve) => {
    const timer = setTimeout(() => retireSession(active), timeoutMs);
    active.pending.set(id, { resolve, timer });
    updateWorkerRef();
    try {
      const request: BoundedRedactionRequest = { id, jobs, patterns };
      active.worker.postMessage(request);
    } catch {
      // A batch the worker cannot hold (an unclonable job) fails closed like an overrun: the
      // retirement resolves the batch it had just queued.
      retireSession(active);
    }
  });
}

/** The active generation, spawning one when none runs. */
function startSession(): WorkerSession | null {
  if (session) return session;
  const modulePath = resolveInternalEntryModulePath(import.meta.url, REDACTION_WORKER_ENTRYPOINT);
  // The entry ships beside the bundle in `dist` and beside the module in source; neither
  // missing means no bounded redaction, and every batch fails closed rather than run unbounded.
  if (!modulePath) return null;
  const worker = new Worker(modulePath, {
    env: {},
    execArgv: modulePath.endsWith('.ts') ? ['--experimental-strip-types'] : [],
  });
  const created: WorkerSession = { worker, pending: new Map(), nextJobId: 0 };
  worker.on('message', (message: BoundedRedactionResponse) => handleWorkerResponse(created, message));
  worker.on('error', () => retireSession(created));
  worker.on('exit', () => retireSession(created));
  worker.unref();
  session = created;
  return created;
}

/**
 * One answer from one generation: the batch it awaits leaves the pending map with the batch's
 * results, or fails closed. A message from a generation the active one already replaced is
 * late: the generation comparison guards it out before the batch map is read.
 */
function handleWorkerResponse(answered: WorkerSession, message: BoundedRedactionResponse): void {
  if (session !== answered) return;
  const batch = answered.pending.get(message.id);
  if (!batch) return;
  clearTimeout(batch.timer);
  answered.pending.delete(message.id);
  updateWorkerRef();
  batch.resolve(message.status === 'complete' ? message.results : undefined);
}

/**
 * Retires a failed generation — the overrun, the worker's own failure, or a batch it cannot
 * hold — back to absent: every batch awaiting it fails closed, the thread is torn down, and
 * the next call spawns a fresh generation. An event from a generation that already retired
 * changes nothing.
 */
function retireSession(retired: WorkerSession): void {
  if (session !== retired) return;
  session = null;
  const batches = [...retired.pending.values()];
  retired.pending.clear();
  for (const batch of batches) {
    clearTimeout(batch.timer);
    batch.resolve(undefined);
  }
  void retired.worker.terminate().catch(() => {});
}

/** The worker holds the loop open only while batches await it; idle, it never does. */
function updateWorkerRef(): void {
  if (!session) return;
  if (session.pending.size > 0) session.worker.ref();
  else session.worker.unref();
}
