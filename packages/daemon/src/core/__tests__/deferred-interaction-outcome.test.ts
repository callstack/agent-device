import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import {
  isPostGestureStabilizationPending,
  markDeferredInteractionOutcome,
  pendingSurfaceStabilization,
  markPostOpenStabilization,
  resolveDeferredInteractionOutcome,
  stripInternalInteractionFlags,
  type DeferredOutcomeSnapshotAttempt,
} from '../deferred-interaction-outcome.ts';
import type { SessionState } from '../session-state.ts';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import type { SettleObservation } from '@agent-device/contracts/interaction';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import {
  deliverySnapshot,
  makeSession,
  pickupSnapshot,
} from './post-gesture-stabilization-fixtures.ts';

/** A first screen: a header and five rows. */
function homeScreenSnapshot(y = 500) {
  return makeSnapshotState([
    { index: 0, type: 'Application', label: 'App', rect: { x: 0, y: 0, width: 390, height: 844 } },
    {
      index: 1,
      parentIndex: 0,
      type: 'StaticText',
      label: 'Home',
      rect: { x: 20, y: 60, width: 200, height: 30 },
    },
    ...Array.from({ length: 5 }, (_, row) => ({
      index: row + 2,
      parentIndex: 0,
      type: 'Button',
      label: `Row ${row}`,
      rect: { x: 20, y: y + row * 50, width: 300, height: 44 },
    })),
  ]);
}

afterEach(() => {
  vi.useRealTimers();
});

function scriptedCapture(snapshots: ReturnType<typeof pickupSnapshot>[]): {
  capture: () => Promise<DeferredOutcomeSnapshotAttempt>;
  calls: () => number;
} {
  let callCount = 0;
  return {
    capture: async () => {
      const snapshot = snapshots[Math.min(callCount, snapshots.length - 1)];
      callCount += 1;
      if (!snapshot) throw new Error('scripted capture exhausted');
      return { snapshot, annotations: {} };
    },
    calls: () => callCount,
  };
}

function resolveParams(
  session: SessionState,
  capture: () => Promise<DeferredOutcomeSnapshotAttempt>,
) {
  return {
    session,
    device: session.device,
    interactiveOnly: false,
    capture,
  };
}

// --- mutation-side marking ---

test('marking is one call for both flags, each keeping its own eligibility gate', () => {
  const session = makeSession('android');
  session.snapshot = pickupSnapshot();

  markDeferredInteractionOutcome({
    session,
    command: 'click',
    positionals: ['100', '200'],
    flags: undefined,
  });

  assert.equal(session.androidSnapshotFreshness?.action, 'click');
  // click is not a stabilizing gesture — its gate declines independently.
  assert.equal(isPostGestureStabilizationPending(session), false);
});

const convergedSettle: SettleObservation = {
  settled: true,
  waitedMs: 600,
  captures: 2,
  quietMs: 300,
  timeoutMs: 3000,
  diff: { summary: { additions: 1, removals: 1, unchanged: 4 }, lines: [] },
};

test('a press whose settle stored a proved-fresh tree retires an earlier freshness window', () => {
  const session = makeSession('android');
  markDeferredInteractionOutcome({ session, command: 'press', positionals: [], flags: undefined });
  session.snapshot = { ...pickupSnapshot(), freshTraversal: true };

  markDeferredInteractionOutcome({
    session,
    command: 'press',
    positionals: [],
    flags: undefined,
    settle: convergedSettle,
  });

  assert.equal(session.androidSnapshotFreshness, undefined);
});

test('a press whose settle never converged keeps the freshness window over a fresh read', () => {
  const { diff: _diff, ...unconverged } = convergedSettle;
  const session = makeSession('android');
  session.snapshot = { ...pickupSnapshot(), freshTraversal: true };

  markDeferredInteractionOutcome({
    session,
    command: 'press',
    positionals: [],
    flags: undefined,
    settle: { ...unconverged, settled: false },
  });

  assert.equal(session.androidSnapshotFreshness?.action, 'press');
});

// #4105: the generic route marks a bare `back` with no settle observation. A proved-fresh tree
// stored before the back is no proof about the screen the back navigated to.
test('a bare back keeps the freshness window over a fresh stored tree', () => {
  const session = makeSession('android');
  session.snapshot = { ...pickupSnapshot(), freshTraversal: true };

  markDeferredInteractionOutcome({ session, command: 'back', positionals: [], flags: undefined });

  assert.equal(session.androidSnapshotFreshness?.action, 'back');
});

test('a scroll marks stabilization but not freshness', () => {
  const session = makeSession('android');
  session.snapshot = pickupSnapshot();

  markDeferredInteractionOutcome({
    session,
    command: 'scroll',
    positionals: ['down'],
    flags: undefined,
  });

  assert.equal(isPostGestureStabilizationPending(session), true);
  assert.equal(session.androidSnapshotFreshness, undefined);
});

test('freshness and stabilization eligibility read the action, not the outer command', () => {
  const session = makeSession('android');
  session.snapshot = pickupSnapshot();

  markDeferredInteractionOutcome({
    session,
    command: 'gesture',
    action: 'swipe',
    positionals: [],
    flags: undefined,
  });

  assert.equal(isPostGestureStabilizationPending(session), true);
  assert.equal(session.androidSnapshotFreshness, undefined);
});

// --- capture-side resolution ---

test('an Apple open that could not observe its app marks stabilization without a baseline', () => {
  const session = makeSession('ios');
  session.snapshot = pickupSnapshot();

  markPostOpenStabilization(session, 'unobservable');

  assert.equal(isPostGestureStabilizationPending(session), true);
  assert.equal(pendingSurfaceStabilization(session)?.action, 'open');
  assert.equal(pendingSurfaceStabilization(session)?.baseline?.signature, undefined);
});

test('every Apple open that launched an app marks a first-screen wait, and an Android open none', () => {
  const readiness = (platform: 'ios' | 'android') =>
    (
      [
        'unobservable',
        'probe-failed',
        'app-unidentified',
        'not-eligible',
        'observable',
        undefined,
      ] as const
    ).map((observation) => {
      const session = makeSession(platform);
      markPostOpenStabilization(session, observation);
      return pendingSurfaceStabilization(session)?.readiness;
    });
  const launched = Array.from({ length: 5 }, () => 'first-screen');

  assert.deepEqual(readiness('ios'), [...launched, undefined]);
  assert.deepEqual(
    readiness('android'),
    Array.from({ length: 6 }, () => undefined),
  );
});

test('an open with postGestureStabilization false marks no wait and drops the replaced record', () => {
  for (const platform of ['ios', 'android'] as const) {
    const session = makeSession(platform);
    session.deferredSurface = {
      kind: 'stabilize',
      action: 'scroll',
      positionals: ['down'],
      markedAt: Date.now(),
    };

    markPostOpenStabilization(session, 'observable', { postGestureStabilization: false });

    assert.equal(session.deferredSurface, undefined, platform);
    assert.equal(isPostGestureStabilizationPending(session), false, platform);
  }
});

test('an open that launched no app keeps the pending record despite the opt-out', () => {
  const session = makeSession('ios');
  session.deferredSurface = {
    kind: 'stabilize',
    action: 'scroll',
    positionals: ['down'],
    markedAt: Date.now(),
  };

  markPostOpenStabilization(session, undefined, { postGestureStabilization: false });

  assert.equal(pendingSurfaceStabilization(session)?.action, 'scroll');
});

test('the first capture after an open waits through a loading tree for the first screen', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  markPostOpenStabilization(session, 'observable');
  const loading = makeSnapshotState([
    { index: 0, type: 'Application', label: 'App', rect: { x: 0, y: 0, width: 390, height: 844 } },
  ]);
  const home = homeScreenSnapshot();
  const { capture } = scriptedCapture([loading, loading, loading, loading, loading, home, home]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  await vi.advanceTimersByTimeAsync(3_000);
  const result = await pendingResult;

  assert.equal(result?.snapshot, home);
  assert.equal(result?.snapshot.postGestureOutcome, undefined);
  assert.equal(isPostGestureStabilizationPending(session), false);
});

test('the first capture after an open does not count the Window root as first-screen content', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  markPostOpenStabilization(session, 'observable');
  const rootsOnly = makeSnapshotState([
    { index: 0, type: 'Application', label: 'App', rect: { x: 0, y: 0, width: 390, height: 844 } },
    { index: 1, parentIndex: 0, type: 'Window', rect: { x: 0, y: 0, width: 390, height: 844 } },
  ]);
  const { capture } = scriptedCapture([rootsOnly]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  await vi.advanceTimersByTimeAsync(11_000);
  const result = await pendingResult;

  assert.equal(result?.snapshot.postGestureOutcome?.kind, 'loading');
});

const APP_ROOT = {
  index: 0,
  type: 'Application',
  label: 'App',
  rect: { x: 0, y: 0, width: 390, height: 844 },
};

test('the first capture after an open keeps waiting through a splash image that holds unchanged', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  markPostOpenStabilization(session, 'observable');
  // The storyboard splash a launched React Native app shows: one unlabeled full-screen image.
  const splash = makeSnapshotState([
    APP_ROOT,
    {
      index: 1,
      parentIndex: 0,
      type: 'Image',
      identifier: 'SplashScreenLegacy',
      rect: { x: 0, y: 0, width: 390, height: 844 },
    },
  ]);
  const home = homeScreenSnapshot();
  const { capture } = scriptedCapture([...Array.from({ length: 12 }, () => splash), home, home]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  await vi.advanceTimersByTimeAsync(4_000);
  const result = await pendingResult;

  assert.equal(result?.snapshot, home);
  assert.equal(result?.snapshot.postGestureOutcome, undefined);
});

test('the first capture after an open does not take a busy indicator for the first screen', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  markPostOpenStabilization(session, 'observable');
  const spinner = makeSnapshotState([
    APP_ROOT,
    {
      index: 1,
      parentIndex: 0,
      type: 'ActivityIndicator',
      label: 'In progress',
      rect: { x: 180, y: 400, width: 30, height: 30 },
    },
  ]);
  const { capture } = scriptedCapture([spinner]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  await vi.advanceTimersByTimeAsync(11_000);
  const result = await pendingResult;

  assert.equal(result?.snapshot.postGestureOutcome?.kind, 'loading');
});

test.each([
  ['a lone status line', {}],
  // #3531: a heading-flagged splash title publishes kind `heading` and is still one text.
  ['a lone heading', { heading: true }],
])(
  'the first capture after an open does not take %s for the first screen',
  async (_name, flags) => {
    vi.useFakeTimers();
    const session = makeSession('ios');
    markPostOpenStabilization(session, 'observable');
    // A cold Expo bundle: one progress line, mirrored by React Native's accessibility element.
    const statusLine = (label: string) => ({
      type: 'StaticText',
      label,
      rect: { x: 10, y: 70, width: 382, height: 14 },
      ...flags,
    });
    const banner = makeSnapshotState([
      APP_ROOT,
      { index: 1, parentIndex: 0, ...statusLine('Bundling 91%…') },
      { index: 2, parentIndex: 1, ...statusLine('Bundling 91%…') },
    ]);
    const home = homeScreenSnapshot();
    const { capture } = scriptedCapture([banner, banner, banner, home, home]);

    const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pendingResult;

    assert.equal(result?.snapshot, home);
    assert.equal(result?.snapshot.postGestureOutcome, undefined);
  },
);

test('the first capture after an open settles a screen of two texts on its first quiet pair', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  markPostOpenStabilization(session, 'observable');
  const twoTexts = makeSnapshotState([
    APP_ROOT,
    {
      index: 1,
      parentIndex: 0,
      type: 'StaticText',
      label: 'Welcome',
      rect: { x: 20, y: 100, width: 350, height: 30 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'StaticText',
      label: 'Sign in to continue',
      rect: { x: 20, y: 140, width: 350, height: 20 },
    },
  ]);
  const { capture, calls } = scriptedCapture([twoTexts, twoTexts]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  await vi.advanceTimersByTimeAsync(1_000);
  const result = await pendingResult;

  assert.equal(calls(), 2);
  assert.equal(result?.snapshot.postGestureOutcome, undefined);
});

test.each([
  ['a one-button', {}],
  // #3531: a header trait makes the button's kind `heading`; it is still a control, not a status line.
  ['a header-traited one-button', { heading: true }],
])(
  'the first capture after an open settles %s first screen on its first quiet pair',
  async (_name, flags) => {
    vi.useFakeTimers();
    const session = makeSession('ios');
    markPostOpenStabilization(session, 'observable');
    const oneButton = makeSnapshotState([
      APP_ROOT,
      {
        index: 1,
        parentIndex: 0,
        type: 'Button',
        label: 'Continue',
        rect: { x: 20, y: 700, width: 350, height: 50 },
        ...flags,
      },
    ]);
    const { capture, calls } = scriptedCapture([oneButton, oneButton]);

    const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pendingResult;

    assert.equal(calls(), 2);
    assert.equal(result?.snapshot.postGestureOutcome, undefined);
  },
);

test('the first capture after an open waits through a root-only tree whatever its quality verdict', async () => {
  const root = makeSnapshotState([
    { index: 0, type: 'Application', label: 'App', rect: { x: 0, y: 0, width: 390, height: 844 } },
  ]);
  const rootOnlyReads: SnapshotState[] = [
    // The runner's verdict on a tree holding only its roots.
    { ...root, snapshotQuality: { state: 'sparse', backend: 'tree', reasonCode: 'sparse-tree' } },
    // A runner that predates verdicts publishes the same tree with none.
    { nodes: root.nodes, createdAt: root.createdAt, backend: 'xctest' },
  ];
  for (const rootOnly of rootOnlyReads) {
    vi.useFakeTimers();
    const session = makeSession('ios');
    markPostOpenStabilization(session, 'observable');
    const home = homeScreenSnapshot();
    const { capture } = scriptedCapture([rootOnly, rootOnly, rootOnly, rootOnly, home, home]);

    const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await pendingResult;

    assert.equal(result?.snapshot, home);
    assert.equal(result?.snapshot.postGestureOutcome, undefined);
  }
});

test('the first capture after an open settles a sparse read that holds content beyond its roots', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  markPostOpenStabilization(session, 'observable');
  const sparse = {
    ...homeScreenSnapshot(),
    snapshotQuality: { state: 'sparse', backend: 'tree', reasonCode: 'budget' } as const,
  };
  const { capture, calls } = scriptedCapture([sparse, sparse]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  await vi.advanceTimersByTimeAsync(1_000);
  const result = await pendingResult;

  assert.equal(calls(), 2);
  assert.equal(result?.snapshot.postGestureOutcome, undefined);
});

test('an open supersedes the stabilization a scroll still owed on the screen it replaced', () => {
  const session = makeSession('ios');
  session.snapshot = homeScreenSnapshot();
  markDeferredInteractionOutcome({
    session,
    command: 'scroll',
    positionals: ['down'],
    flags: undefined,
  });
  assert.ok(pendingSurfaceStabilization(session)?.baseline);

  markPostOpenStabilization(session, 'observable');

  const pending = pendingSurfaceStabilization(session);
  assert.equal(pending?.action, 'open');
  assert.equal(pending?.readiness, 'first-screen');
  assert.equal(pending?.baseline, undefined);
});

test('the first capture after an open marks a tree that never showed a first screen as loading', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  markPostOpenStabilization(session, 'observable');
  const { capture } = scriptedCapture([makeSnapshotState([])]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  await vi.advanceTimersByTimeAsync(11_000);
  const result = await pendingResult;

  assert.equal(result?.snapshot.nodes.length, 0);
  assert.deepEqual(result?.snapshot.postGestureOutcome, {
    kind: 'loading',
    gesture: { action: 'open', positionals: [] },
  });
});

test('the first capture after an unobserved open reads the list where it came to rest', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  markPostOpenStabilization(session, 'unobservable');
  const { capture, calls } = scriptedCapture([
    homeScreenSnapshot(319),
    homeScreenSnapshot(406),
    homeScreenSnapshot(406),
  ]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  for (let step = 0; step < 10; step += 1) {
    await vi.advanceTimersByTimeAsync(200);
  }
  const result = await pendingResult;

  assert.equal(calls(), 3);
  assert.equal(result?.snapshot.nodes[2]?.rect?.y, 406);
  assert.equal(result?.snapshot.postGestureOutcome, undefined);
  assert.equal(isPostGestureStabilizationPending(session), false);
});

test('nothing deferred resolves to undefined without capturing', async () => {
  const session = makeSession('ios');
  const { capture, calls } = scriptedCapture([pickupSnapshot()]);

  const result = await resolveDeferredInteractionOutcome(resolveParams(session, capture));

  assert.equal(result, undefined);
  assert.equal(calls(), 0);
});

test('a pending stabilization resolves through the quiet-window loop and clears itself', async () => {
  vi.useFakeTimers();
  const session = makeSession('android');
  session.snapshot = pickupSnapshot();
  markDeferredInteractionOutcome({
    session,
    command: 'scroll',
    positionals: ['down'],
    flags: undefined,
  });
  const { capture, calls } = scriptedCapture([deliverySnapshot()]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  for (let step = 0; step < 10; step += 1) {
    await vi.advanceTimersByTimeAsync(200);
  }
  const result = await pendingResult;

  assert.ok(result?.snapshot);
  assert.ok(calls() >= 2, `expected the loop to poll at least twice, saw ${calls()}`);
  assert.equal(isPostGestureStabilizationPending(session), false);
  assert.equal(result?.warnings, undefined);
});

test('a proven no-effect gesture is stamped on the resolved capture tree (iOS accept-stale)', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  session.snapshot = pickupSnapshot();
  markDeferredInteractionOutcome({
    session,
    command: 'scroll',
    positionals: ['down'],
    flags: undefined,
  });
  // Every post-gesture capture still matches the pre-gesture baseline.
  const { capture } = scriptedCapture([pickupSnapshot()]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  for (let step = 0; step < 30; step += 1) {
    await vi.advanceTimersByTimeAsync(200);
  }
  const result = await pendingResult;

  assert.deepEqual(result?.snapshot.postGestureOutcome, {
    kind: 'no-effect',
    gesture: { action: 'scroll', positionals: ['down'] },
  });
  assert.equal(isPostGestureStabilizationPending(session), false);
});

test('android freshness recovery re-captures past a stale dump and clears the window', async () => {
  vi.useFakeTimers();
  const session = makeSession('android');
  session.snapshot = pickupSnapshot();
  // A comparison-safe 20-node baseline so the sharp-drop ratio can fire.
  const baseline = pickupSnapshot();
  baseline.nodes = Array.from({ length: 20 }, (_, index) => ({
    ref: `e${index}`,
    index,
    type: 'Button',
    label: `item-${index}`,
  }));
  baseline.comparisonSafe = true;
  session.snapshot = baseline;
  markDeferredInteractionOutcome({
    session,
    command: 'click',
    positionals: ['100', '200'],
    flags: undefined,
  });
  // First capture: 2 anonymous nodes (sharp drop, no content) → suspicious.
  const staleDump = pickupSnapshot();
  staleDump.nodes = [
    { ref: 'e0', index: 0, type: 'View' },
    { ref: 'e1', index: 1, type: 'View' },
  ];
  const { capture, calls } = scriptedCapture([staleDump, deliverySnapshot()]);

  const pendingResult = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  for (let step = 0; step < 10; step += 1) {
    await vi.advanceTimersByTimeAsync(250);
  }
  const result = await pendingResult;

  assert.equal(calls(), 2);
  assert.equal(result?.freshness?.retryCount, 1);
  assert.equal(result?.freshness?.staleAfterRetries, false);
  assert.equal(session.androidSnapshotFreshness, undefined);
});

// #4105: the failed CI shape end-to-end. A bare `back` from the Automation screen stores a
// 21-node comparison-safe baseline that already lists the toolbar's `Navigate up`. The first
// capture is the 2-node mid-transition dump — the scroll area plus that leftover button — and
// must be distrusted, so the loop re-captures and delivers the Settings screen.
test("a back whose first capture is the previous screen's leftover chrome re-captures the destination", async () => {
  vi.useFakeTimers();
  const session = makeSession('android');
  const baseline = pickupSnapshot();
  baseline.nodes = [
    ...Array.from({ length: 20 }, (_, index) => ({
      ref: `e${index}`,
      index,
      type: 'Button',
      label: `automation-${index}`,
    })),
    { ref: 'e20', index: 20, type: 'Button', label: 'Navigate up' },
  ];
  baseline.comparisonSafe = true;
  session.snapshot = baseline;
  markDeferredInteractionOutcome({
    session,
    command: 'back',
    positionals: [],
    flags: undefined,
  });
  const midTransition = pickupSnapshot();
  midTransition.nodes = [
    { ref: 'e0', index: 0, type: 'ScrollView' },
    { ref: 'e1', index: 1, type: 'Button', label: 'Navigate up', hittable: true },
  ];
  const { capture, calls } = scriptedCapture([midTransition, deliverySnapshot()]);

  const pendingResult = resolveDeferredInteractionOutcome({
    ...resolveParams(session, capture),
    interactiveOnly: true,
  });
  for (let step = 0; step < 10; step += 1) {
    await vi.advanceTimersByTimeAsync(250);
  }
  const result = await pendingResult;

  assert.equal(calls(), 2, 'the leftover tree must cost one re-capture');
  assert.equal(
    result?.snapshot.nodes.some((node) => node.label === 'Delivery'),
    true,
  );
  assert.equal(result?.freshness?.retryCount, 1);
  assert.equal(result?.freshness?.staleAfterRetries, false);
  assert.equal(session.androidSnapshotFreshness, undefined);
});

test('stripInternalInteractionFlags removes internal interaction controls', () => {
  assert.deepEqual(
    stripInternalInteractionFlags({
      platform: 'ios',
      postGestureStabilization: true,
    }),
    { platform: 'ios' },
  );
});

test('only the first comparison may reuse a launch sample and the live screen wins', async () => {
  vi.useFakeTimers();
  const session = makeSession('ios');
  markPostOpenStabilization(session, 'observable');
  const first = homeScreenSnapshot();
  const live = homeScreenSnapshot();
  const capture = vi.fn(scriptedCapture([first, live]).capture);
  const pending = resolveDeferredInteractionOutcome(resolveParams(session, capture));
  await vi.advanceTimersByTimeAsync(199);
  assert.deepEqual(capture.mock.calls, [[true]]);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal((await pending)?.snapshot, live);
  assert.deepEqual(capture.mock.calls, [[true], []]);
});
