import { EXEC_COMMAND_PHASE } from '@agent-device/host-kit/command';
import { DIAGNOSTIC_STDERR_PREFIX } from '@agent-device/host-kit/diagnostics';
import { RETRY_PHASE } from '@agent-device/host-kit/retry';
import {
  ANDROID_SNAPSHOT_HELPER_CAPTURE_PHASE,
  ANDROID_SNAPSHOT_HELPER_SESSION_CAPTURE_PHASE,
  ANDROID_TOUCH_HELPER_GESTURE_PHASE,
} from '@agent-device/platform-android/mechanics';
import { median } from './stats.ts';
import type {
  MeasurementProfile,
  Platform,
  Sample,
  SampleProfile,
  SettleFacts,
  SnapshotFacts,
  Timing,
} from './types.ts';

// The platform-apple façades and the root client export only what production code consumes, so
// these phase names stay literal here.
const RUNNER_COMMAND_SEND_PHASE = 'ios_runner_command_send';
const RUNNER_PREFLIGHT_PHASE = 'ios_runner_readiness_preflight';
const SNAPSHOT_SOURCE_ACQUIRE_PHASE = 'ios.snapshot-source.acquire';
const SNAPSHOT_SOURCE_RECOVERY_PHASE = 'ios_snapshot_source_recovery';
const DAEMON_REQUEST_PHASE = 'daemon_request';

type DiagnosticEvent = {
  ts?: string;
  level?: string;
  phase?: string;
  durationMs?: number;
  data?: Record<string, unknown>;
};

const STABILIZATION_PHASE = /settle|stabiliz/i;
const FALLBACK_TEXT_LIMIT = 140;

function addTiming(map: Record<string, Timing>, key: string, durationMs: number | undefined): void {
  const entry = (map[key] ??= { count: 0, totalMs: 0 });
  entry.count += 1;
  entry.totalMs += durationMs ?? 0;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, FALLBACK_TEXT_LIMIT)
    : undefined;
}

function eventDuration(event: DiagnosticEvent): number | undefined {
  if (typeof event.durationMs === 'number') return event.durationMs;
  const nested = event.data?.durationMs;
  return typeof nested === 'number' ? nested : undefined;
}

/**
 * Reads one daemon request log (`--debug` ndjson). Process spawns count once, at their `settled`
 * event. Runner commands are XCTest runner commands on iOS and helper gestures on Android. Snapshot
 * sources are the iOS accessibility producers and the Android helper transports. Fallbacks name
 * every degraded path the request took: snapshot-source errors, truncated recovery, and warn- or
 * error-level phases.
 */
export function profileRequestLog(ndjson: string): SampleProfile {
  const profile: SampleProfile = {
    phases: {},
    runnerCommands: {},
    spawns: {},
    snapshotSources: {},
    retries: 0,
    stabilization: { count: 0, totalMs: 0 },
    fallbacks: [],
  };
  const fallbacks = new Set<string>();
  const addSource = (producer: string, event: DiagnosticEvent, answered = true): void => {
    const entry = (profile.snapshotSources[producer] ??= { count: 0, totalMs: 0, failures: 0 });
    entry.count += 1;
    entry.totalMs += eventDuration(event) ?? 0;
    const error = text(event.data?.error);
    const failed = error !== undefined || event.level === 'error';
    if (failed || !answered) entry.failures += 1;
    if (failed) fallbacks.add(`${producer}: ${error ?? 'failed'}`);
  };
  let firstTs: number | undefined;
  let lastTs: number | undefined;
  for (const line of ndjson.split('\n')) {
    if (!line.trim()) continue;
    let event: DiagnosticEvent;
    try {
      event = JSON.parse(line) as DiagnosticEvent;
    } catch {
      continue;
    }
    const phase = event.phase;
    if (!phase) continue;
    const ts = typeof event.ts === 'string' ? Date.parse(event.ts) : Number.NaN;
    if (Number.isFinite(ts)) {
      firstTs ??= ts;
      lastTs = ts;
    }
    const data = event.data ?? {};
    const duration = eventDuration(event);
    if (phase === EXEC_COMMAND_PHASE) {
      if (data.event !== 'settled') continue;
      addTiming(profile.spawns, text(data.command) ?? 'unknown', duration);
    } else if (phase === RUNNER_COMMAND_SEND_PHASE) {
      addTiming(profile.runnerCommands, text(data.command) ?? 'unknown', duration);
    } else if (phase === SNAPSHOT_SOURCE_ACQUIRE_PHASE) {
      addSource(text(data.producer) ?? 'unknown', event);
    } else if (
      phase === ANDROID_SNAPSHOT_HELPER_SESSION_CAPTURE_PHASE ||
      phase === ANDROID_SNAPSHOT_HELPER_CAPTURE_PHASE
    ) {
      addSource(
        `android-helper/${text(data.transport) ?? 'unknown'}`,
        event,
        data.answered !== false,
      );
    } else if (phase === ANDROID_TOUCH_HELPER_GESTURE_PHASE) {
      addTiming(profile.runnerCommands, 'gesture', duration);
      if (event.level === 'error') fallbacks.add(`${phase}: ${text(data.error) ?? 'failed'}`);
    } else if (phase === SNAPSHOT_SOURCE_RECOVERY_PHASE && data.truncated === true) {
      fallbacks.add(
        `${text(data.producer) ?? 'unknown'}: truncated at ${String(data.acceptedLevels)} levels`,
      );
    } else if (phase === RETRY_PHASE && data.event === 'attempt_failed') {
      profile.retries += 1;
    } else if (event.level === 'warn' || event.level === 'error') {
      fallbacks.add(`${phase}${text(data.reason) ? `: ${text(data.reason)}` : ''}`);
    }
    if (STABILIZATION_PHASE.test(phase)) {
      profile.stabilization.count += 1;
      profile.stabilization.totalMs += duration ?? 0;
    }
    addTiming(profile.phases, phase, duration);
  }
  profile.fallbacks = [...fallbacks].sort();
  if (firstTs !== undefined && lastTs !== undefined) profile.requestSpanMs = lastTs - firstTs;
  return profile;
}

/** A host operation that the comparison counts per request. */
export type OperationCounter = {
  id: 'spawns' | 'runner-sends' | 'runner-preflights';
  label: string;
  // The platforms whose request logs record every such operation of the named scope.
  platforms: readonly Platform[];
  scope: string;
  count: (profile: SampleProfile) => number;
};

export const OPERATION_COUNTERS: readonly OperationCounter[] = [
  {
    id: 'spawns',
    label: 'process spawns',
    platforms: ['ios', 'android'],
    // A settled event does not record `detached`, so those spawns cannot be told apart.
    scope:
      'daemon host commands that settled during the request, `detached: true` ones included; client-side, synchronous, and `runCmdDetached` spawns are not counted',
    count: (profile) => sumTimings(profile.spawns).count,
  },
  {
    id: 'runner-sends',
    label: 'runner command sends',
    // The Android log times touch-helper gestures only, not every helper command.
    platforms: ['ios'],
    scope:
      'XCTest command sends; preflight, status, shutdown, and adoption-probe sends are not counted, and connect retries inside one send count once',
    count: (profile) => profile.phases[RUNNER_COMMAND_SEND_PHASE]?.count ?? 0,
  },
  {
    id: 'runner-preflights',
    label: 'runner preflights',
    platforms: ['ios'],
    scope: '`uptime` readiness preflights; a skipped preflight is not counted',
    count: (profile) => profile.phases[RUNNER_PREFLIGHT_PHASE]?.count ?? 0,
  },
];

/** Reads the client's `daemon_request` timer and request id from `--debug` stderr. */
export function readClientDiagnostics(stderr: string): { daemonMs?: number; requestId?: string } {
  for (const line of stderr.split('\n')) {
    const start = line.indexOf(DIAGNOSTIC_STDERR_PREFIX);
    if (start < 0) continue;
    try {
      const event = JSON.parse(line.slice(start + DIAGNOSTIC_STDERR_PREFIX.length)) as {
        phase?: string;
        durationMs?: number;
        requestId?: string;
      };
      if (event.phase === DAEMON_REQUEST_PHASE) {
        return { daemonMs: event.durationMs, requestId: event.requestId };
      }
    } catch {
      // A truncated diagnostic line carries no timer.
    }
  }
  return {};
}

/** Reads the settle outcome of a `--settle` response. */
export function readSettleFacts(json: unknown): SettleFacts | undefined {
  const settle = (json as { data?: { settle?: Record<string, unknown> } } | undefined)?.data
    ?.settle;
  if (!settle || typeof settle.waitedMs !== 'number') return undefined;
  return {
    waitedMs: settle.waitedMs,
    captures: typeof settle.captures === 'number' ? settle.captures : undefined,
    settled: typeof settle.settled === 'boolean' ? settle.settled : undefined,
  };
}

/** Reads snapshot quality facts from a `--json` snapshot response. */
export function readSnapshotFacts(json: unknown): SnapshotFacts | undefined {
  const data = (json as { data?: Record<string, unknown> } | undefined)?.data;
  if (!data || !Array.isArray(data.nodes)) return undefined;
  const nodes = data.nodes as { depth?: unknown }[];
  const quality = (data.snapshotQuality ?? {}) as Record<string, unknown>;
  const depths = nodes.map((node) => (typeof node.depth === 'number' ? node.depth : 0));
  const android = (data.androidSnapshot ?? {}) as Record<string, unknown>;
  return {
    backend: text(quality.backend),
    transport: text(android.helperTransport),
    state: text(quality.state),
    reasonCode: text(quality.reasonCode),
    nodeCount: nodes.length,
    maxDepth: depths.length > 0 ? Math.max(...depths) : undefined,
    truncated: typeof data.truncated === 'boolean' ? data.truncated : undefined,
  };
}

function medianOrNull(values: number[]): number | null {
  return values.length === 0 ? null : median(values);
}

function sumTimings(map: Record<string, Timing>): Timing {
  return Object.values(map).reduce(
    (sum, t) => ({ count: sum.count + t.count, totalMs: sum.totalMs + t.totalMs }),
    { count: 0, totalMs: 0 },
  );
}

function tally(counts: Record<string, number>, keys: Iterable<string>): void {
  for (const key of new Set(keys)) counts[key] = (counts[key] ?? 0) + 1;
}

/**
 * Summarizes the successful samples' profiles. Medians describe a typical request; producers,
 * backends, and fallbacks count how many samples took each path.
 */
export function aggregateProfiles(samples: Sample[]): MeasurementProfile | null {
  const profiled = samples.filter((s) => s.ok && s.profile);
  if (profiled.length === 0) return null;
  const profiles = profiled.map((s) => s.profile!);
  const producers: Record<string, number> = {};
  const backends: Record<string, number> = {};
  const fallbacks: Record<string, number> = {};
  for (const sample of profiled) {
    const profile = sample.profile!;
    tally(
      producers,
      Object.entries(profile.snapshotSources)
        .filter(([, source]) => source.count > source.failures)
        .map(([producer]) => producer),
    );
    if (profile.runnerCommands.snapshot) tally(producers, ['apple-runner']);
    if (sample.snapshot?.backend) {
      const { backend, state, reasonCode } = sample.snapshot;
      tally(backends, [[backend, state, reasonCode].filter(Boolean).join('/')]);
    }
    tally(fallbacks, profile.fallbacks);
  }
  const phaseNames = new Set(profiles.flatMap((p) => Object.keys(p.phases)));
  const topPhases = [...phaseNames]
    .map((phase) => ({
      phase,
      medianMs: median(profiles.map((p) => p.phases[phase]?.totalMs ?? 0)),
    }))
    .filter((entry) => entry.medianMs > 0)
    .sort((a, b) => b.medianMs - a.medianMs)
    .slice(0, 5);
  return {
    runnerMs: medianOrNull(profiles.map((p) => sumTimings(p.runnerCommands).totalMs)),
    spawnCount: medianOrNull(profiles.map((p) => sumTimings(p.spawns).count)),
    spawnMs: medianOrNull(profiles.map((p) => sumTimings(p.spawns).totalMs)),
    snapshotSourceMs: medianOrNull(profiles.map((p) => sumTimings(p.snapshotSources).totalMs)),
    stabilizationMs: medianOrNull(profiles.map((p) => p.stabilization.totalMs)),
    settleWaitMs: medianOrNull(profiled.flatMap((s) => (s.settle ? [s.settle.waitedMs] : []))),
    retries: profiles.reduce((sum, p) => sum + p.retries, 0),
    producers,
    backends,
    fallbacks,
    topPhases,
  };
}
