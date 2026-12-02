import { emitDiagnostic } from './host.ts';
import type { RunnerSession } from './runner-session-types.ts';

/** The key the artifact build's own reported duration is filed under. */
export const BUILD_XCTESTRUN_TIMING = 'build_xctestrun';

/** Timings measured inside another phase: reported per key, never added to the startup total. */
const NESTED_STARTUP_TIMINGS: ReadonlySet<string> = new Set([BUILD_XCTESTRUN_TIMING]);

/** Records one build step's wall-clock under `phase` and reports it as its own diagnostic. */
export async function measureRunnerStartupStep<T>(
  timings: Record<string, number>,
  phase: string,
  task: () => Promise<T> | T,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await task();
  } finally {
    const durationMs = Date.now() - startedAt;
    timings[phase] = durationMs;
    emitDiagnostic({
      level: 'debug',
      phase: `ios_runner_startup_${phase}`,
      durationMs,
    });
  }
}

/** Reports the whole startup breakdown once, as the sum of the steps that are not nested. */
export function emitRunnerStartupTimings(session: RunnerSession, command: string): void {
  if (session.startupTimingsReported || !session.startupTimings) return;
  session.startupTimingsReported = true;
  const totalMs = Object.entries(session.startupTimings).reduce(
    (sum, [phase, ms]) => (NESTED_STARTUP_TIMINGS.has(phase) ? sum : sum + ms),
    0,
  );
  emitDiagnostic({
    level: 'info',
    phase: 'ios_runner_session_startup_timings',
    durationMs: totalMs,
    data: {
      command,
      sessionId: session.sessionId,
      ready: session.state === 'ready',
      logicalLeaseContext: session.logicalLeaseContext,
      timings: session.startupTimings,
    },
  });
}
