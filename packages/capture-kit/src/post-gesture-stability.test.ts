import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { ObservationClock } from './observe-until.ts';
import {
  formatPostGestureOutcomeWarning,
  runPostGestureStabilityLoop,
  type PostGestureBaseline,
  type PostGesturePreActionBaseline,
  type PostGestureStabilityDecision,
  type PostGestureStabilityHooks,
  type PostGestureStabilityPending,
} from './post-gesture-stability.ts';

vi.mock('@agent-device/host-kit/diagnostics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/diagnostics')>();
  return { ...actual, emitDiagnostic: vi.fn() };
});

beforeEach(() => {
  vi.mocked(emitDiagnostic).mockClear();
});

type Surface = Readonly<{
  signature: readonly string[];
  costMs: number;
  backend?: string;
  quietComparisonKey?: string;
  orderedAcquisition?: true;
  /** Whether this read shows a launched app's first screen; absent reads count as one. */
  firstScreen?: boolean;
}>;

// The negative half of these lines is type-level: each @ts-expect-error fails `pnpm typecheck`
// the moment the baseline union would accept a post-action reading as pre-action evidence again
// (#3868). The pre-action-only slots are the pending record's baseline and the accept-stale
// payload; only the writer may fill them.
test('the baseline union rejects a post-action reading in every pre-action slot', () => {
  const postAction: PostGestureBaseline<readonly string[]> = {
    provenance: 'post-action',
    signature: ['a'],
    comparisonKey: 'key',
  };
  // @ts-expect-error a rebased baseline is not pre-action evidence for the pending record
  const pendingBaseline: PostGesturePreActionBaseline<readonly string[]> = postAction;
  const pending: PostGestureStabilityPending<readonly string[]> = {
    action: 'scroll',
    positionals: ['down'],
    // @ts-expect-error a rebased baseline is not pre-action evidence for the pending record
    baseline: postAction,
  };
  const decision = undefined as unknown as PostGestureStabilityDecision<readonly string[]>;
  const consumeDistrust = () => {
    if (decision.verdict === 'distrust') {
      // @ts-expect-error a distrust decision exposes no pre-action baseline to consume
      void decision.preActionBaseline;
    }
  };
  // @ts-expect-error a baseline is constructed complete: the comparison key is not optional
  const keyless: PostGesturePreActionBaseline<readonly string[]> = {
    provenance: 'pre-action',
    signature: ['a'],
  };

  void [pendingBaseline, pending, keyless, decision, consumeDistrust];
});

function fakeClock(): ObservationClock & { advance(ms: number): void } {
  let nowMs = 0;
  return {
    now: () => nowMs,
    advance: (ms) => {
      nowMs += ms;
    },
    sleep: async (ms) => {
      nowMs += ms;
    },
  };
}

/** Captures that each cost their own `costMs` of clock time and ignore any signal. */
function hooksFor(
  clock: ReturnType<typeof fakeClock>,
  surfaces: readonly Surface[],
): PostGestureStabilityHooks<Surface, readonly string[]> {
  let calls = 0;
  const same = (a: readonly string[], b: readonly string[]) => a.join() === b.join();
  const identity = (entry: string) => entry.split('@')[0];
  return {
    capture: async () => {
      const surface = surfaces[calls];
      calls += 1;
      if (!surface) throw new Error('the loop captured more surfaces than the case supplied');
      clock.advance(surface.costMs);
      return surface;
    },
    readSurface: (value) => ({
      signature: value.signature,
      comparisonKey: value.backend ?? 'xctest',
      quietComparisonKey: value.quietComparisonKey,
      orderedAcquisition: value.orderedAcquisition,
    }),
    signaturesStable: same,
    classifyBaselineEvidence: (baseline, quiet) =>
      same(baseline.signature, quiet.signature) ? 'unchanged' : 'changed',
    hasNewIdentifiedContent: (baseline, current) => {
      const before = new Set(baseline.map(identity));
      return current.some((entry) => !before.has(identity(entry)));
    },
    surfacesIdentical: same,
    summarizeDivergence: () => ({}),
    showsFirstScreen: (value) => value.firstScreen ?? true,
  };
}

const PENDING = { action: 'scroll', positionals: ['down'] };

function preActionBaseline(
  signature: readonly string[],
  comparisonKey: string,
): PostGesturePreActionBaseline<readonly string[]> {
  return { provenance: 'pre-action', signature, comparisonKey };
}

function diagnostics(phase: string): unknown[] {
  return vi.mocked(emitDiagnostic).mock.calls.filter(([event]) => event.phase === phase);
}

function timeoutWarnings(): unknown[] {
  return diagnostics('post_gesture_snapshot_stabilization_timeout');
}

test('a capture that runs past the remaining budget is judged and ends unsettled, not thrown', async () => {
  const clock = fakeClock();
  const late: Surface = { signature: ['b'], costMs: 2_000 };

  const outcome = await runPostGestureStabilityLoop({
    pending: PENDING,
    hooks: hooksFor(clock, [{ signature: ['a'], costMs: 0 }, late]),
    clock,
  });

  assert.equal(outcome.value, late);
  assert.deepEqual(outcome.postGestureOutcome, {
    kind: 'unsettled',
    gesture: { action: 'scroll', positionals: ['down'] },
  });
  assert.equal(timeoutWarnings().length, 1);
});

test('a first capture slower than the whole budget still forms a quiet pair', async () => {
  const clock = fakeClock();
  const quiet: Surface = { signature: ['a'], costMs: 0 };

  const outcome = await runPostGestureStabilityLoop({
    pending: PENDING,
    hooks: hooksFor(clock, [{ signature: ['a'], costMs: 2_000 }, quiet]),
    clock,
  });

  assert.equal(outcome.value, quiet);
  assert.equal(outcome.postGestureOutcome, undefined);
  assert.equal(timeoutWarnings().length, 0);
});

test('a capture error ends the loop by rethrowing that error', async () => {
  const clock = fakeClock();
  const failure = new Error('capture failed');
  const hooks = hooksFor(clock, []);

  await assert.rejects(
    runPostGestureStabilityLoop({
      pending: PENDING,
      hooks: {
        ...hooks,
        capture: async () => {
          throw failure;
        },
      },
      clock,
    }),
    (error) => error === failure,
  );
});

test('a quiet pair on a rebased baseline settles instead of distrusting it to the cap', async () => {
  const clock = fakeClock();
  const atRest: Surface = { signature: ['moved'], costMs: 0, backend: 'bridge' };

  const outcome = await runPostGestureStabilityLoop({
    pending: { ...PENDING, baseline: preActionBaseline(['moved'], 'runner') },
    hooks: hooksFor(clock, [atRest, atRest, atRest]),
    clock,
  });

  assert.equal(outcome.value, atRest);
  assert.equal(outcome.postGestureOutcome, undefined);
  assert.equal(diagnostics('post_gesture_snapshot_baseline_rebased').length, 1);
  assert.equal(diagnostics('post_gesture_snapshot_stale_accept').length, 0);
  assert.ok(clock.now() < 1_500, `settled after ${clock.now()}ms`);
});

test('a rebased quiet stream settles across distinct unknown-generation capture IDs', async () => {
  const clock = fakeClock();
  const captures = Array.from({ length: 10 }, (_, index) => ({
    signature: ['moved'],
    costMs: 0,
    backend: `runner-capture-${index}`,
    quietComparisonKey: 'runner-target',
  }));

  const outcome = await runPostGestureStabilityLoop({
    pending: { ...PENDING, baseline: preActionBaseline(['before'], 'pre-gesture-capture') },
    hooks: hooksFor(clock, captures),
    clock,
  });

  assert.equal(timeoutWarnings().length, 0);
  assert.equal(diagnostics('post_gesture_snapshot_baseline_rebased').length, 1);
  assert.equal(outcome.value, captures[2]);
});

test('a quiet pair matching a same-backend baseline is still distrusted to the cap', async () => {
  const clock = fakeClock();
  const unchanged: Surface = { signature: ['before'], costMs: 0, backend: 'bridge' };

  await runPostGestureStabilityLoop({
    pending: { ...PENDING, baseline: preActionBaseline(['before'], 'bridge') },
    hooks: hooksFor(
      clock,
      Array.from({ length: 40 }, () => unchanged),
    ),
    clock,
  });

  assert.equal(diagnostics('post_gesture_snapshot_baseline_rebased').length, 0);
  assert.equal(diagnostics('post_gesture_snapshot_stale_accept').length, 1);
  assert.ok(clock.now() >= 3_500, `accepted after ${clock.now()}ms`);
});

test('a live change lets a quiet return to the original surface settle', async () => {
  const clock = fakeClock();
  const before = {
    signature: ['before'],
    costMs: 100,
    backend: 'bridge',
    orderedAcquisition: true,
  } as const;
  const refreshing = { ...before, signature: ['before', 'Refreshing…'] };

  const outcome = await runPostGestureStabilityLoop({
    pending: { ...PENDING, baseline: preActionBaseline(before.signature, before.backend) },
    hooks: hooksFor(clock, [refreshing, ...Array<Surface>(20).fill(before)]),
    clock,
  });

  assert.equal(outcome.value, before);
  assert.equal(outcome.postGestureOutcome, undefined);
  assert.equal(clock.now(), 700);
  assert.equal(diagnostics('post_gesture_snapshot_stale_accept').length, 0);
});

test('an edge bounce that shifts the same identities still reports no-effect', async () => {
  const clock = fakeClock();
  const before = {
    signature: ['row1@100', 'row2@150'],
    costMs: 0,
    backend: 'bridge',
    orderedAcquisition: true,
  } as const;
  const midBounce = { ...before, signature: ['row1@130', 'row2@180'] };

  const outcome = await runPostGestureStabilityLoop({
    pending: { ...PENDING, baseline: preActionBaseline(before.signature, before.backend) },
    hooks: hooksFor(clock, [midBounce, ...Array<Surface>(20).fill(before)]),
    clock,
  });

  assert.equal(outcome.postGestureOutcome?.kind, 'no-effect');
  assert.equal(diagnostics('post_gesture_snapshot_stale_accept').length, 1);
});

test('a different capture surface invalidates a prior live change', async () => {
  const clock = fakeClock();
  const before = {
    signature: ['before'],
    costMs: 0,
    backend: 'bridge',
    orderedAcquisition: true,
  } as const;
  const refreshing = { ...before, signature: ['refreshing'] };
  const otherSurface = { ...before, signature: ['other'], backend: 'runner' };

  const outcome = await runPostGestureStabilityLoop({
    pending: { ...PENDING, baseline: preActionBaseline(before.signature, before.backend) },
    hooks: hooksFor(clock, [refreshing, otherSurface, ...Array<Surface>(20).fill(before)]),
    clock,
  });

  assert.equal(outcome.postGestureOutcome?.kind, 'no-effect');
  assert.equal(diagnostics('post_gesture_snapshot_stale_accept').length, 1);
});

test('equal reads across a capture key switch need another read to settle', async () => {
  const clock = fakeClock();
  const moved = {
    signature: ['moved'],
    costMs: 0,
    backend: 'bridge',
    orderedAcquisition: true,
  } as const;
  const moving = { ...moved, signature: ['moving'] };
  const otherSurface = { ...moved, backend: 'other-presentation' };
  const confirmed = { ...moved };

  const outcome = await runPostGestureStabilityLoop({
    pending: { ...PENDING, baseline: preActionBaseline(['before'], moved.backend) },
    hooks: hooksFor(clock, [moving, otherSurface, moved, confirmed]),
    clock,
  });

  assert.equal(clock.now(), 600);
  assert.equal(outcome.value, confirmed);
  assert.equal(outcome.postGestureOutcome, undefined);
});

test('an effect that lands after a rebase keeps the loop polling until the moved surface is quiet', async () => {
  const clock = fakeClock();
  const rebasedRead: Surface = { signature: ['before'], costMs: 0, backend: 'bridge' };
  const moving: Surface = { signature: ['moving'], costMs: 0, backend: 'bridge' };
  const moved: Surface = { signature: ['moved'], costMs: 0, backend: 'bridge' };

  const outcome = await runPostGestureStabilityLoop({
    pending: { ...PENDING, baseline: preActionBaseline(['before'], 'runner') },
    hooks: hooksFor(clock, [rebasedRead, rebasedRead, moving, moved, moved]),
    clock,
  });

  assert.equal(outcome.value, moved);
  assert.equal(outcome.postGestureOutcome, undefined);
  assert.equal(diagnostics('post_gesture_snapshot_baseline_rebased').length, 1);
  assert.equal(diagnostics('post_gesture_snapshot_stale_accept').length, 0);
});

// --- first-screen readiness after an app launch ---

const LAUNCH = { action: 'open', positionals: [], readiness: 'first-screen' as const };

function launchSurface(name: string, firstScreen: boolean, costMs = 50): Surface {
  return { signature: [name], costMs, firstScreen };
}

test('a launch keeps polling through a splash that holds unchanged until the first screen appears', async () => {
  const clock = fakeClock();
  const splash = launchSurface('splash', false);
  const home = launchSurface('home', true);

  const outcome = await runPostGestureStabilityLoop({
    pending: LAUNCH,
    // Ten reads a 200 ms poll apart: the splash holds unchanged for over 2 s.
    hooks: hooksFor(clock, [...Array.from({ length: 10 }, () => splash), home, home]),
    clock,
  });

  assert.equal(outcome.value, home);
  assert.equal(outcome.postGestureOutcome, undefined);
  assert.ok(clock.now() > 2_000, `a quiet splash settled after ${clock.now()}ms`);
});

test('a launch returns on the first quiet pair that shows the first screen', async () => {
  const clock = fakeClock();
  const home = launchSurface('home', true);

  const outcome = await runPostGestureStabilityLoop({
    pending: LAUNCH,
    hooks: hooksFor(clock, [home, home]),
    clock,
  });

  assert.equal(outcome.value, home);
  assert.equal(outcome.postGestureOutcome, undefined);
  assert.ok(clock.now() < 500, `settled after ${clock.now()}ms`);
});

test('a launch whose budget expires on a loading tree reports the app as loading', async () => {
  const clock = fakeClock();
  const loading = launchSurface('loading', false);

  const outcome = await runPostGestureStabilityLoop({
    pending: LAUNCH,
    hooks: hooksFor(
      clock,
      Array.from({ length: 60 }, () => loading),
    ),
    clock,
  });

  assert.equal(outcome.value, loading);
  assert.deepEqual(outcome.postGestureOutcome, {
    kind: 'loading',
    gesture: { action: 'open', positionals: [] },
  });
  assert.ok(clock.now() >= 10_000 && clock.now() < 10_500, `gave up after ${clock.now()}ms`);
  assert.match(formatPostGestureOutcomeWarning(outcome.postGestureOutcome!), /still loading/);
});

test('a launch whose first screen never quiets reports it unsettled, not loading', async () => {
  const clock = fakeClock();
  const frames = Array.from({ length: 60 }, (_, frame) => launchSurface(`frame ${frame}`, true));

  const outcome = await runPostGestureStabilityLoop({
    pending: LAUNCH,
    hooks: hooksFor(clock, frames),
    clock,
  });

  assert.equal(outcome.postGestureOutcome?.kind, 'unsettled');
  assert.ok(clock.now() >= 10_000, `gave up after ${clock.now()}ms`);
});

test('a gesture record never applies the first-screen rule to an empty tree', async () => {
  const clock = fakeClock();
  const empty = launchSurface('empty', false);

  const outcome = await runPostGestureStabilityLoop({
    pending: PENDING,
    hooks: hooksFor(clock, [empty, empty]),
    clock,
  });

  assert.equal(outcome.value, empty);
  assert.equal(outcome.postGestureOutcome, undefined);
});
