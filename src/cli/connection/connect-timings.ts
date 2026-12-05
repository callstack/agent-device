import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';

/**
 * The client stages of a hosted connect. `create` covers the create request
 * and the grant: the cloud API answers it once a device is allocated. `lease` includes the first
 * connection to the attached daemon. `receipt` runs after the result is written, so only the
 * diagnostic reports it.
 */
export type ConnectStage = ReceiptStage | 'receipt';

/** The stages that run before the readiness receipt is built, so the receipt can report them. */
const RECEIPT_STAGES = [
  'auth',
  'lock',
  'cleanup',
  'plugins',
  'create',
  'renewal',
  'attach',
  'lease',
  'probe',
  'commit',
] as const;

export type ReceiptStage = (typeof RECEIPT_STAGES)[number];

export type ConnectTiming = { stage: ConnectStage; ms: number };

/** One stage duration as the readiness receipt sends it: whole milliseconds within the cap. */
export type ReceiptTiming = { stage: ReceiptStage; ms: number };

/** The cloud session API takes at most this many entries and this duration per entry. */
const RECEIPT_TIMINGS_MAX_ENTRIES = 32;
const RECEIPT_TIMING_MAX_MS = 300_000;

/**
 * Monotonic per-stage durations of one connect, in the order each stage first ran. A stage that runs
 * again, such as the probe after a renewal, adds to its first entry. A stage that did not run has
 * no entry.
 */
export type ConnectTimings = {
  measure<T>(stage: ConnectStage, run: () => Promise<T>): Promise<T>;
  /** Starts a stage that ends where another call begins, such as a lock wait. */
  begin(stage: ConnectStage): () => void;
  entries(): ConnectTiming[];
  /**
   * The stages so far, as the readiness receipt sends them. A running stage, such as the commit
   * that writes the receipt, counts up to now.
   */
  receiptTimings(): ReceiptTiming[];
};

export function startConnectTimings(): ConnectTimings {
  const totals = new Map<ConnectStage, number>();
  const running = new Set<{ stage: ConnectStage; startedAt: number }>();
  const begin = (stage: ConnectStage) => {
    const run = { stage, startedAt: performance.now() };
    running.add(run);
    return () => {
      if (!running.delete(run)) return;
      totals.set(stage, (totals.get(stage) ?? 0) + performance.now() - run.startedAt);
    };
  };
  const rounded = (durations: Map<ConnectStage, number>) =>
    [...durations].map(([stage, ms]) => ({ stage, ms: Math.round(ms) }));
  return {
    begin,
    async measure(stage, run) {
      const end = begin(stage);
      try {
        return await run();
      } finally {
        end();
      }
    },
    entries: () => rounded(totals),
    receiptTimings: () => {
      const now = performance.now();
      const durations = new Map(totals);
      for (const { stage, startedAt } of running) {
        durations.set(stage, (durations.get(stage) ?? 0) + now - startedAt);
      }
      return toReceiptTimings(rounded(durations)) ?? [];
    },
  };
}

/**
 * The entries the readiness receipt may carry: known stages before the receipt, one entry each,
 * whole milliseconds within the cap. Any other entry is dropped. Undefined when none is left.
 */
export function toReceiptTimings(value: unknown): ReceiptTiming[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<ReceiptStage>();
  const timings: ReceiptTiming[] = [];
  for (const entry of value as unknown[]) {
    if (timings.length === RECEIPT_TIMINGS_MAX_ENTRIES) break;
    if (!entry || typeof entry !== 'object') continue;
    const { stage, ms } = entry as Record<string, unknown>;
    if (!isReceiptStage(stage) || seen.has(stage)) continue;
    if (!Number.isSafeInteger(ms) || (ms as number) < 0 || (ms as number) > RECEIPT_TIMING_MAX_MS) {
      continue;
    }
    seen.add(stage);
    timings.push({ stage, ms: ms as number });
  }
  return timings.length > 0 ? timings : undefined;
}

function isReceiptStage(stage: unknown): stage is ReceiptStage {
  return (RECEIPT_STAGES as readonly unknown[]).includes(stage);
}

/** Records the stages, the receipt included, in the debug log once a connect settles. */
export function reportConnectTimings(timings: ConnectTimings, session: string): void {
  emitDiagnostic({
    level: 'info',
    phase: 'hosted_connect_timings',
    data: { session, timings: timings.entries() },
  });
}

export function renderConnectTimings(timings: readonly ConnectTiming[]): string {
  return `Timings: ${timings.map(({ stage, ms }) => `${stage} ${ms}ms`).join(', ')}`;
}
