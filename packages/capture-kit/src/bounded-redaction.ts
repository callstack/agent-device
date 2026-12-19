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

type BoundedRedactionRequest = Readonly<{
  id: number;
  jobs: readonly BoundedRedactionJob[];
  patterns: readonly RegExp[];
}>;

type BoundedRedactionResponse = Readonly<{
  id: number;
  ok: boolean;
  results?: readonly BoundedRedactionResult[];
}>;

type PendingBatch = {
  resolve: (results: readonly BoundedRedactionResult[] | undefined) => void;
  timer: ReturnType<typeof setTimeout>;
};

let worker: Worker | null = null;
let nextJobId = 0;
const pendingBatches = new Map<number, PendingBatch>();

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
  const active = obtainWorker();
  if (!active) return undefined;
  nextJobId += 1;
  const id = nextJobId;
  return new Promise<readonly BoundedRedactionResult[] | undefined>((resolve) => {
    const timer = setTimeout(() => failWorker(active), timeoutMs);
    pendingBatches.set(id, { resolve, timer });
    updateWorkerRef();
    try {
      const request: BoundedRedactionRequest = { id, jobs, patterns };
      active.postMessage(request);
    } catch {
      // A batch the worker cannot hold (an unclonable job) fails closed like an overrun.
      failWorker(active);
      resolve(undefined);
    }
  });
}

function obtainWorker(): Worker | null {
  if (worker) return worker;
  const modulePath = resolveInternalEntryModulePath(import.meta.url, REDACTION_WORKER_ENTRYPOINT);
  // The entry ships beside the bundle in `dist` and beside the module in source; neither
  // missing means no bounded redaction, and every batch fails closed rather than run unbounded.
  if (!modulePath) return null;
  const created = new Worker(modulePath, {
    env: {},
    execArgv: modulePath.endsWith('.ts') ? ['--experimental-strip-types'] : [],
  });
  created.on('message', (message: BoundedRedactionResponse) => handleWorkerMessage(message));
  created.on('error', () => failWorker(created));
  created.on('exit', () => failWorker(created));
  created.unref();
  worker = created;
  return created;
}

function handleWorkerMessage(message: BoundedRedactionResponse): void {
  const batch = pendingBatches.get(message.id);
  if (!batch) return;
  clearTimeout(batch.timer);
  pendingBatches.delete(message.id);
  updateWorkerRef();
  batch.resolve(message.ok ? message.results : undefined);
}

/**
 * Ends a failed worker and fails every batch awaiting it; the overrun or failure tears the
 * thread down, so no batch survives it, and the next call spawns a fresh worker. An event from
 * a worker a later call already replaced changes nothing.
 */
function failWorker(failed: Worker): void {
  if (worker !== failed) return;
  worker = null;
  const batches = [...pendingBatches.values()];
  pendingBatches.clear();
  for (const batch of batches) {
    clearTimeout(batch.timer);
    batch.resolve(undefined);
  }
  void failed.terminate().catch(() => {});
}

function updateWorkerRef(): void {
  if (!worker) return;
  if (pendingBatches.size > 0) worker.ref();
  else worker.unref();
}
