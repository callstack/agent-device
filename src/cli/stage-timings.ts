export function startStageTimings<Stage extends string>() {
  const start = performance.now();
  const totals = new Map<Stage, number>();
  const running = new Set<{ stage: Stage; startedAt: number }>();
  const begin = (stage: Stage) => {
    const run = { stage, startedAt: performance.now() };
    running.add(run);
    return () => {
      if (!running.delete(run)) return;
      totals.set(stage, (totals.get(stage) ?? 0) + performance.now() - run.startedAt);
    };
  };
  const rounded = (durations: Map<Stage, number>) =>
    [...durations].map(([stage, ms]) => ({ stage, ms: Math.round(ms) }));
  return {
    begin,
    elapsedMs: () => Math.round(performance.now() - start),
    async measure<T>(stage: Stage, run: () => Promise<T>) {
      const end = begin(stage);
      try {
        return await run();
      } finally {
        end();
      }
    },
    entries: () => rounded(totals),
    includingRunning: () => {
      const now = performance.now();
      const durations = new Map(totals);
      for (const { stage, startedAt } of running) {
        durations.set(stage, (durations.get(stage) ?? 0) + now - startedAt);
      }
      return rounded(durations);
    },
  };
}
