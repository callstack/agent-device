import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';

/**
 * The client stages of a hosted connect. `create` covers the create request
 * and the grant: the cloud API answers it once a device is allocated. `lease` includes the first
 * connection to the attached daemon. `receipt` runs after the result is written, so only the
 * diagnostic reports it.
 */
export type ConnectStage =
  | 'auth'
  | 'lock'
  | 'cleanup'
  | 'plugins'
  | 'create'
  | 'renewal'
  | 'attach'
  | 'lease'
  | 'probe'
  | 'commit'
  | 'receipt';

export type ConnectTiming = { stage: ConnectStage; ms: number };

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
};

export function startConnectTimings(): ConnectTimings {
  const totals = new Map<ConnectStage, number>();
  const begin = (stage: ConnectStage) => {
    const startedAt = performance.now();
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      totals.set(stage, (totals.get(stage) ?? 0) + performance.now() - startedAt);
    };
  };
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
    entries: () => [...totals].map(([stage, ms]) => ({ stage, ms: Math.round(ms) })),
  };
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
