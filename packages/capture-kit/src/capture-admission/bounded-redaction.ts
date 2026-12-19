/**
 * Host-configured redaction rules run on app-controlled text, and a valid but pathological
 * pattern can consume unbounded time on it. The rules run in a disposable worker instead: the
 * deadline terminates the worker, and a job that overruns it (or fails) yields no output, so the
 * caller discards the affected marker, chunk, or window rather than showing text the rules did
 * not finish protecting.
 */

/** Measured host rules finish in milliseconds; two seconds already delays the daemon far past one request. */
const REDACTION_DEADLINE_MS = 2_000;

/** One redaction job: `complete` runs the writer's whole-text segmentation, else the single chunk. */
export type BoundedRedactionJob = Readonly<{ text: string; complete: boolean }>;

/**
 * The app-log writer's own redaction over `jobs`, in order. `undefined` means the batch overran
 * the deadline or failed: no result stands in for text the rules did not finish redacting.
 */
export async function redactAppLogTextsBounded(
  jobs: readonly BoundedRedactionJob[],
  patterns: readonly RegExp[],
  timeoutMs: number = REDACTION_DEADLINE_MS,
): Promise<readonly string[] | undefined> {
  if (jobs.length === 0) return [];
  // No configured rules redact nothing; the text stands as it arrived without spawning.
  if (patterns.length === 0) return jobs.map((job) => job.text);
  const { Worker } = await import('node:worker_threads');
  const worker = new Worker(WORKER_SOURCE, { eval: true });
  try {
    return await new Promise<readonly string[] | undefined>((resolve) => {
      const finish = (results: readonly string[] | undefined) => {
        clearTimeout(timer);
        resolve(results);
        void worker.terminate();
      };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      worker.once('message', (message: { ok: boolean; results?: readonly string[] }) => {
        finish(message.ok ? message.results : undefined);
      });
      worker.once('error', () => finish(undefined));
      void worker.postMessage({ jobs, patterns });
    });
  } finally {
    await worker.terminate();
  }
}

/**
 * The worker runs the writer's own functions — one implementation of the redaction — imported
 * from this package's source, which ships unbundled so the relative URL resolves everywhere.
 * The eval source inherits the spawning package's module system, which is ESM throughout.
 */
const WORKER_SOURCE = [
  "import { parentPort } from 'node:worker_threads';",
  `import { redactAppLogText, redactCompleteAppLogText } from ${JSON.stringify(
    new URL('./app-log-files.ts', import.meta.url).href,
  )};`,
  "parentPort.on('message', ({ jobs, patterns }) => {",
  '  try {',
  '    parentPort.postMessage({',
  '      ok: true,',
  '      results: jobs.map(({ text, complete }) =>',
  '        complete',
  '          ? redactCompleteAppLogText(text, patterns)',
  '          : redactAppLogText(text, patterns),',
  '      ),',
  '    });',
  '  } catch {',
  '    parentPort.postMessage({ ok: false });',
  '  }',
  '});',
].join('\n');
