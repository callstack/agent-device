import { Worker } from 'node:worker_threads';
import type { ReasonTable } from '@agent-device/kernel/errors';
import { AppError } from '@agent-device/kernel/errors';
import { resolveInternalEntryModulePath } from './internal-entry.ts';

/**
 * Host-configured redaction rules run on app-controlled text, and a valid but pathological
 * pattern can consume unbounded time on it. The writer's redaction runs in one long-lived
 * worker instead: the deadline terminates the worker and fails the batch, and the next call
 * respawns it, so a caller never shows text the rules did not finish protecting and the daemon
 * is never stalled by app-controlled text meeting a slow rule.
 */

// Why app-log text cannot be redacted.
const APP_LOG_REDACTION_REASONS = {
  // A redaction pattern in `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` does not compile; `details.patternIndex` names the field and the pattern text is not echoed.
  redactPatternInvalid: { reason: 'app_log_redact_pattern_invalid' },
  // The configured patterns did not finish redacting a window within their deadline, so the window was refused rather than shown.
  redactionIncomplete: { reason: 'app_log_redaction_incomplete' },
} as const satisfies ReasonTable<'logs'>;

/** The window a redaction batch could not finish: shown text would carry what the rules did not reach. */
export function appLogRedactionIncompleteError(): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'AGENT_DEVICE_APP_LOG_REDACT_PATTERNS did not finish redacting the app log within its deadline, so the window was refused rather than shown.',
    { reason: APP_LOG_REDACTION_REASONS.redactionIncomplete.reason },
  );
}

/**
 * Splits `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS` on commas outside groups, character classes, and
 * `{m,n}` quantifiers. Write `\,` for any other literal comma.
 */
export function resolveAppLogRedactionPatterns(env: NodeJS.ProcessEnv): RegExp[] {
  // `patternIndex` is the field's position in the variable, empty fields included.
  return splitTopLevelPatternList(env.AGENT_DEVICE_APP_LOG_REDACT_PATTERNS ?? '')
    .map((part, patternIndex) => ({ pattern: part.trim(), patternIndex }))
    .filter(({ pattern }) => pattern.length > 0)
    .map(({ pattern, patternIndex }) => {
      try {
        return new RegExp(pattern, 'gi');
      } catch {
        // The pattern text and the engine's message can quote the secret the rule protects.
        throw new AppError(
          'INVALID_ARGS',
          `AGENT_DEVICE_APP_LOG_REDACT_PATTERNS entry ${patternIndex + 1} is not a valid regular expression`,
          { reason: APP_LOG_REDACTION_REASONS.redactPatternInvalid.reason, patternIndex },
        );
      }
    });
}

/**
 * One regex token: an escape, a whole character class, a `{m}`/`{m,}`/`{m,n}` quantifier, or one
 * other character. Only parentheses nest; a brace that is not a quantifier is a literal.
 */
const PATTERN_TOKEN_RE = /\\[\s\S]?|\[(?:\\[\s\S]|[^\]\\])*\]?|\{\d+(?:,\d*)?\}|[\s\S]/g;

function splitTopLevelPatternList(value: string): string[] {
  const parts: string[] = [''];
  let depth = 0;
  for (const [token] of value.matchAll(PATTERN_TOKEN_RE)) {
    if (token === ',' && depth === 0) {
      parts.push('');
      continue;
    }
    if (token === '(') depth += 1;
    else if (token === ')') depth = Math.max(0, depth - 1);
    parts[parts.length - 1] += token;
  }
  return parts;
}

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
