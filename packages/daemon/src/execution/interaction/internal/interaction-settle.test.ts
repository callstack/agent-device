import type { CommandFlags } from '@agent-device/contracts/command';
import { legacyDispatchCapture } from '../../../__tests__/support/legacy-snapshot-capture-fixture.ts';
import { test, expect, vi, beforeEach } from 'vitest';
import { createInteractionRuntime, handleInteractionCommands } from '../index.ts';
import type { SessionStore } from '../../../core/session-store.ts';
import type { SessionRef, SessionState } from '../../../core/session-state.ts';
import { buildSnapshotState } from '@agent-device/capture-kit/snapshot-state';
import { setSessionSnapshot } from '../../session-snapshot.ts';
import {
  activateCompleteRefFrame,
  expireRefFrame,
  refFrameState,
  refFrameTree,
} from '../../../core/ref-frame.ts';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import { makeIosSession } from '../../../__tests__/support/session-factories.ts';
import {
  clearRequestAbortRegistration,
  registerRequestAbort,
} from '@agent-device/host-kit/request';
import { IOS_SIMULATOR } from '@agent-device/test-kit';
import {
  getRuntimeBindings,
  mockFillPoint,
  mockTapPoint,
  resetGetRuntimeFixture,
} from '../../__tests__/interaction-get-runtime-fixture.ts';
import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { installLegacyCaptureInteractorResolution } from '../../../__tests__/support/legacy-capture-interactor-resolution.ts';
import { createTouchCommandSurface } from '../../../__tests__/support/touch-command-surface-fake.ts';
import { createCommandSurfaceAgentDevice } from '@agent-device/command-runtime';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import type { SettleObservation } from '@agent-device/contracts/interaction';
import type { SnapshotNode } from '@agent-device/kernel/snapshot';

// #1101 --settle daemon response shape: the settle payload (diff + settled +
// refsGeneration) rides the wire response through the shared builder, and a
// diff-carrying settle response is ref-issuing (activates a partial frame).
// Quiet windows are tuned down (--settle-quiet 25) so no test waits real time
// beyond a few poll ticks.

installLegacyCaptureInteractorResolution();

const mockCaptureSnapshotForSession = vi.hoisted(() => vi.fn());

const BEFORE_NODES = [
  { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 390, height: 844 } },
  {
    index: 1,
    parentIndex: 0,
    type: 'Button',
    label: 'Continue',
    rect: { x: 10, y: 20, width: 120, height: 44 },
    hittable: true,
  },
];

const AFTER_NODES = [
  { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 390, height: 844 } },
  {
    index: 1,
    parentIndex: 0,
    type: 'StaticText',
    label: 'Welcome!',
    rect: { x: 10, y: 20, width: 120, height: 44 },
    hittable: true,
  },
];

async function emulateCaptureSnapshotForSession(
  ref: SessionRef,
  flags: CommandFlags | undefined,
  sessionStore: SessionStore,
  contextFromFlags: (
    flags: CommandFlags | undefined,
    appBundleId?: string,
    traceLogPath?: string,
  ) => Record<string, unknown>,
  options: { interactiveOnly: boolean },
) {
  const session = sessionStore.requireCurrent(ref);
  const effectiveFlags = { ...(flags ?? {}), snapshotInteractiveOnly: options.interactiveOnly };
  const snapshotData = (await legacyDispatchCapture(
    session.device,
    'snapshot',
    [],
    effectiveFlags.out,
    contextFromFlags(effectiveFlags, session.appBundleId, session.trace?.outPath),
  )) as Parameters<typeof buildSnapshotState>[0];
  const snapshot = buildSnapshotState(snapshotData ?? {}, effectiveFlags);
  setSessionSnapshot(sessionStore.requireCurrent(ref), snapshot);
  return snapshot;
}

function seedSession(sessionName: string, sessionStore: ReturnType<typeof makeSessionStore>) {
  const session = makeIosSession(sessionName);
  setSessionSnapshot(
    session,
    buildSnapshotState({ nodes: BEFORE_NODES, backend: 'xctest', producer: 'apple-runner' }, {}),
  );
  // The seed emulates a snapshot response that issued these refs: a complete,
  // active ref frame (ADR 0014).
  activateCompleteRefFrame(session);
  sessionStore.publish(sessionName, session);
  return session;
}

const diffKey = (node: SnapshotNode) => `${node.type}|${node.label ?? ''}`;

/**
 * A stand-in for the command family's settled diff, keyed by role and label: enough for the daemon
 * to have added lines that carry refs minted from the settled tree, removed lines that carry none,
 * and, when nothing was added, the unchanged interactive tail. How the real diff is computed is
 * pinned beside it, in packages/command-runtime/src/commands/interaction/runtime/settle.test.ts.
 */
function settledDiff(baseline: SnapshotNode[] | undefined, settled: SnapshotNode[]) {
  const before = baseline ?? [];
  const beforeKeys = new Set(before.map(diffKey));
  const settledKeys = new Set(settled.map(diffKey));
  const added = settled.filter((node) => !beforeKeys.has(diffKey(node)));
  const removed = before.filter((node) => !settledKeys.has(diffKey(node)));
  const unchanged = settled.filter((node) => beforeKeys.has(diffKey(node)));
  return {
    diff: {
      summary: { additions: added.length, removals: removed.length, unchanged: unchanged.length },
      lines: [
        ...removed.map((node) => ({
          kind: 'removed' as const,
          text: `${node.type} "${node.label}"`,
        })),
        ...added.map((node) => ({
          kind: 'added' as const,
          text: `${node.type} "${node.label}"`,
          ref: node.ref,
        })),
      ],
    },
    tail:
      added.length === 0
        ? unchanged.flatMap((node) =>
            node.hittable && node.label && node.ref
              ? [{ ref: node.ref, role: (node.type ?? '').toLowerCase(), label: node.label }]
              : [],
          )
        : undefined,
  };
}

/**
 * The touch command surface with the post-action observation `--settle` owes: it captures the
 * settled tree through the config's backend under the settle budget's deadline and answers with the
 * diff, or with the unavailable/stalled verdict the command family reports when that capture fails.
 */
const settlingSurface = createTouchCommandSurface({
  observeSettle: async ({ settle, baseline, capture }): Promise<SettleObservation> => {
    const quietMs = settle.quietMs ?? 500;
    const timeoutMs = settle.timeoutMs ?? 10_000;
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      const settled = await capture({ signal: deadline });
      const { diff, tail } = settledDiff(baseline, settled.nodes);
      return {
        settled: true,
        waitedMs: 0,
        captures: 1,
        quietMs,
        timeoutMs,
        diff,
        ...(tail ? { tail } : {}),
      };
    } catch (error) {
      return {
        settled: false,
        waitedMs: 0,
        captures: 1,
        quietMs,
        timeoutMs,
        hint: deadline.aborted
          ? 'A snapshot capture stalled past the settle budget, so no settled diff is shown.'
          : `Settle observation unavailable (${error instanceof Error ? error.message : String(error)}).`,
      };
    }
  },
});

test('interaction runtime inherits the registered daemon request signal', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'request-signal';
  const requestId = 'request-signal-id';
  seedSession(sessionName, sessionStore);
  const registration = registerRequestAbort(requestId);
  expect(registration).toBeDefined();

  try {
    const runtime = await createInteractionRuntime({
      createCommandSurface: settlingSurface,
      platformServices: daemonPlatformServicesFixture(),
      req: {
        token: 't',
        session: sessionName,
        command: 'press',
        positionals: ['label=Continue'],
        meta: { requestId },
      },
      sessionName,
      sessionStore,
      contextFromFlags,
      captureSnapshotForSession: mockCaptureSnapshotForSession,
    });

    expect(runtime.signal).toBe(registration?.controller.signal);
  } finally {
    clearRequestAbortRegistration(registration);
  }
});

function mockCommandDispatch(params: {
  snapshots: Array<Array<Partial<SnapshotNode> & { index: number; type: string }>>;
}) {
  let snapshotCalls = 0;
  legacyDispatchCapture.mockImplementation(async (_device, command) => {
    if (command === 'snapshot') {
      const nodes = params.snapshots[Math.min(snapshotCalls, params.snapshots.length - 1)];
      snapshotCalls += 1;
      return { nodes, backend: 'xctest', producer: 'apple-runner' };
    }
    return {};
  });
}

const contextFromFlags = () => ({});

beforeEach(() => {
  resetGetRuntimeFixture();
  legacyDispatchCapture.mockReset();
  legacyDispatchCapture.mockResolvedValue({});
  mockTapPoint.mockImplementation(async (input) => {
    return await legacyDispatchCapture(
      IOS_SIMULATOR,
      'press',
      [String(input.point.x), String(input.point.y)],
      undefined,
      input.execution,
    );
  });
  mockFillPoint.mockImplementation(async (input) => {
    return await legacyDispatchCapture(
      IOS_SIMULATOR,
      'fill',
      [String(input.point.x), String(input.point.y), input.text],
      undefined,
      input.execution,
    );
  });
  mockCaptureSnapshotForSession.mockReset();
  mockCaptureSnapshotForSession.mockImplementation(emulateCaptureSnapshotForSession);
});

const SETTLE_FLAGS = { settle: true, settleQuietMs: 25, timeoutMs: 2_000 };

type SettlePayload = {
  settled: boolean;
  captures: number;
  quietMs: number;
  timeoutMs: number;
  refsGeneration?: number;
  diff?: {
    summary: { additions: number; removals: number; unchanged: number };
    lines: Array<{ kind: string; text: string; ref?: string }>;
  };
  tail?: Array<{ ref: string; role: string; label?: string }>;
  tailTruncated?: boolean;
  hint?: string;
};

function expectOkData(
  response: Awaited<ReturnType<typeof handleInteractionCommands>>,
): Record<string, unknown> {
  expect(response?.ok).toBe(true);
  if (!response || response.ok !== true) throw new Error('expected an ok daemon response');
  return (response.data ?? {}) as Record<string, unknown>;
}

function expectInvalidArgs(
  response: Awaited<ReturnType<typeof handleInteractionCommands>>,
): Record<string, unknown> {
  expect(response?.ok).toBe(false);
  if (!response || response.ok !== false) throw new Error('expected an invalid daemon response');
  expect(response.error?.code).toBe('INVALID_ARGS');
  return (response.error ?? {}) as Record<string, unknown>;
}

test('press --settle responds with the settled diff, refsGeneration, and activates a partial ref frame', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'settle-press';
  seedSession(sessionName, sessionStore);
  // Resolution capture sees the pre-action tree; settle captures see the
  // settled post-action tree.
  mockCommandDispatch({ snapshots: [BEFORE_NODES, AFTER_NODES, AFTER_NODES, AFTER_NODES] });

  const response = await handleInteractionCommands({
    createCommandSurface: settlingSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['label=Continue'],
      flags: { ...SETTLE_FLAGS },
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    captureSnapshotForSession: mockCaptureSnapshotForSession,
    ...getRuntimeBindings(),
  });

  const data = expectOkData(response);
  const settle = data.settle as SettlePayload;
  expect(settle).toBeTruthy();
  expect(settle.settled).toBe(true);
  expect(settle.quietMs).toBe(25);
  expect(settle.timeoutMs).toBe(2_000);
  const diff = settle.diff as NonNullable<SettlePayload['diff']>;
  expect(diff.summary).toEqual({ additions: 1, removals: 1, unchanged: 1 });
  const added = diff.lines.find((line) => line.kind === 'added');
  expect(added).toEqual({ kind: 'added', text: expect.stringContaining('Welcome!'), ref: 'e2' });

  const session = sessionStore.get(sessionName) as SessionState;
  // The settle response handed the settled tree's refs to the client: it
  // activated a partial frame and the payload carries the stored generation.
  expect(refFrameState(session)).toBe('active');
  expect(settle.refsGeneration).toBe(session.snapshotGeneration);
  // The settled tree became the stored session snapshot.
  expect(session.snapshot?.nodes.some((node) => node.label === 'Welcome!')).toBe(true);
});

test('held touch settle publishes refs into the current record of its scoped lifetime', async () => {
  const sessionStore = makeSessionStore();
  const address = 'cwd:touch-settle:default';
  const seeded = seedSession(address, sessionStore);
  seeded.name = 'default';
  const ref = sessionStore.lookup(address)!;
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let captures = 0;
  legacyDispatchCapture.mockImplementation(async (_device, command) => {
    if (command !== 'snapshot') return {};
    captures += 1;
    if (captures === 2) {
      enter();
      await held;
    }
    return {
      nodes: captures === 1 ? BEFORE_NODES : AFTER_NODES,
      backend: 'xctest',
      producer: 'apple-runner',
    };
  });
  const running = handleInteractionCommands({
    createCommandSurface: settlingSurface,
    req: {
      token: 't',
      session: address,
      command: 'press',
      positionals: ['label=Continue'],
      flags: { ...SETTLE_FLAGS },
    },
    sessionName: address,
    sessionStore,
    contextFromFlags,
    ...getRuntimeBindings(),
  });
  try {
    await entered;
    expect(refFrameState(ref.session)).toBe('expired');
    sessionStore.update(ref, {
      trace: {
        outPath: 'rebuilt-trace',
        startedAt: 1,
        owner: { tenantId: undefined, leaseVerifier: null },
      },
    });
    release();
    const settle = expectOkData(await running).settle as SettlePayload;
    const current = sessionStore.requireCurrent(ref);
    expect(current.snapshot?.nodes.some((node) => node.label === 'Welcome!')).toBe(true);
    expect(refFrameState(current)).toBe('active');
    expect(refFrameTree(current)).toBe(current.snapshot);
    expect(settle.refsGeneration).toBe(current.snapshotGeneration);
    expect(refFrameState(ref.session)).toBe('expired');
    expect(sessionStore.lookup('default')).toBeUndefined();
  } finally {
    release();
    await running.catch(() => {});
  }
});

const MODAL_BEFORE_NODES = [
  { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 390, height: 844 } },
  {
    index: 1,
    parentIndex: 0,
    type: 'Button',
    label: 'Continue',
    rect: { x: 10, y: 20, width: 120, height: 44 },
    hittable: true,
  },
  {
    index: 2,
    parentIndex: 0,
    type: 'Button',
    label: 'OK',
    rect: { x: 10, y: 100, width: 120, height: 44 },
    hittable: true,
  },
];

// Modal dismissed: Continue survives unchanged, OK is gone — a removals-only
// diff with nothing added.
const MODAL_AFTER_NODES = [
  { index: 0, type: 'Application', rect: { x: 0, y: 0, width: 390, height: 844 } },
  {
    index: 1,
    parentIndex: 0,
    type: 'Button',
    label: 'Continue',
    rect: { x: 10, y: 20, width: 120, height: 44 },
    hittable: true,
  },
];

test('press --settle on a removals-only diff attaches the unchanged interactive tail at the diff generation', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'settle-tail';
  seedSession(sessionName, sessionStore);
  mockCommandDispatch({
    snapshots: [MODAL_BEFORE_NODES, MODAL_AFTER_NODES, MODAL_AFTER_NODES],
  });

  const response = await handleInteractionCommands({
    createCommandSurface: settlingSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['label=OK'],
      flags: { ...SETTLE_FLAGS },
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    captureSnapshotForSession: mockCaptureSnapshotForSession,
    ...getRuntimeBindings(),
  });

  const data = expectOkData(response);
  const settle = data.settle as SettlePayload;
  expect(settle.diff?.summary).toEqual({ additions: 0, removals: 1, unchanged: 2 });
  expect(settle.diff?.lines.some((line) => line.kind === 'added')).toBe(false);
  expect(settle.tail).toEqual([{ ref: 'e2', role: 'button', label: 'Continue' }]);
  // Same generation as the diff: the tail rides the settled tree that was
  // just stored as the session snapshot.
  const session = sessionStore.get(sessionName) as SessionState;
  expect(settle.refsGeneration).toBe(session.snapshotGeneration);
});

test('press --settle rejects an expired-frame ref before dispatch or observation', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'settle-stale-ref';
  const session = seedSession(sessionName, sessionStore);
  // ADR 0014: a device action since the snapshot expired the ref frame.
  expireRefFrame(session);
  legacyDispatchCapture.mockRejectedValue(
    new Error('dispatch should not be called for an expired-frame ref'),
  );

  const response = await handleInteractionCommands({
    createCommandSurface: settlingSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['@e2'],
      flags: { ...SETTLE_FLAGS },
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    captureSnapshotForSession: mockCaptureSnapshotForSession,
    ...getRuntimeBindings(),
  });

  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('COMMAND_FAILED');
    expect(response.error.message).toMatch(/expired ref frame/);
    expect(response.error.details?.reason).toBe('ref_frame_expired');
    expect(String(response.error.details?.hint)).toMatch(/refs were issued/);
  }
  expect(mockCaptureSnapshotForSession).not.toHaveBeenCalled();
  expect(refFrameState(sessionStore.get(sessionName)!)).toBe('expired');
});

test('a settle observation without a diff leaves ref staleness untouched', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'settle-stalled';
  seedSession(sessionName, sessionStore);
  let snapshotCalls = 0;
  legacyDispatchCapture.mockImplementation(async (_device, command) => {
    if (command === 'snapshot') {
      snapshotCalls += 1;
      if (snapshotCalls === 1)
        return { nodes: BEFORE_NODES, backend: 'xctest', producer: 'apple-runner' };
      throw new Error('AX bridge crashed');
    }
    return {};
  });

  const response = await handleInteractionCommands({
    createCommandSurface: settlingSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['label=Continue'],
      flags: { ...SETTLE_FLAGS },
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    captureSnapshotForSession: mockCaptureSnapshotForSession,
    ...getRuntimeBindings(),
  });

  // The press still succeeds; the observation reports its own failure.
  const data = expectOkData(response);
  const settle = data.settle as SettlePayload;
  expect(settle.settled).toBe(false);
  expect(settle.diff).toBeUndefined();
  expect(settle.hint).toMatch(/Settle observation unavailable/);
  // The press mutated (expiring the frame) and no partial frame was published,
  // so the frame stays expired — refs are stale until a fresh snapshot.
  expect(refFrameState(sessionStore.get(sessionName)!)).toBe('expired');
});

test('a stalled settle capture receives its deadline signal and leaves the interaction responsive', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'settle-capture-deadline';
  seedSession(sessionName, sessionStore);
  let captureCalls = 0;
  let observedAbort = false;
  mockCaptureSnapshotForSession.mockImplementation(
    async (
      _session: SessionRef,
      _flags: CommandFlags | undefined,
      _sessionStore: SessionStore,
      _contextFromFlags: typeof contextFromFlags,
      options: { interactiveOnly: boolean; signal?: AbortSignal },
    ) => {
      captureCalls += 1;
      if (captureCalls === 1) {
        return buildSnapshotState(
          { nodes: BEFORE_NODES, backend: 'xctest', producer: 'apple-runner' },
          {},
        );
      }
      return await new Promise((_resolve, reject) => {
        const fallback = setTimeout(
          () => reject(new Error('settle capture did not receive cancellation')),
          1_000,
        );
        const onAbort = () => {
          clearTimeout(fallback);
          observedAbort = true;
          reject(signal?.reason);
        };
        const signal = options.signal;
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    },
  );

  const startedAt = Date.now();
  const response = await handleInteractionCommands({
    createCommandSurface: settlingSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['label=Continue'],
      flags: { settle: true, settleQuietMs: 25, timeoutMs: 75 },
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    captureSnapshotForSession: mockCaptureSnapshotForSession,
    ...getRuntimeBindings(),
  });

  const data = expectOkData(response);
  const settle = data.settle as SettlePayload;
  expect(settle.settled).toBe(false);
  expect(settle.diff).toBeUndefined();
  expect(settle.hint).toMatch(/capture stalled past the settle budget/i);
  expect(observedAbort).toBe(true);
  expect(Date.now() - startedAt).toBeLessThan(500);
});

test('bare timeout without --settle stays compatible', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'settle-guard';
  seedSession(sessionName, sessionStore);
  mockCommandDispatch({ snapshots: [BEFORE_NODES] });

  const compatible = await handleInteractionCommands({
    createCommandSurface: settlingSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['label=Continue'],
      flags: { timeoutMs: 2_000 },
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    captureSnapshotForSession: mockCaptureSnapshotForSession,
    ...getRuntimeBindings(),
  });

  const data = expectOkData(compatible);
  expect(data.settle).toBeUndefined();
});

test('settle-specific tuning flags without --settle are rejected', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'settle-guard';
  seedSession(sessionName, sessionStore);
  mockCommandDispatch({ snapshots: [BEFORE_NODES] });

  const response = await handleInteractionCommands({
    createCommandSurface: settlingSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['label=Continue'],
      flags: { settleQuietMs: 25 },
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    captureSnapshotForSession: mockCaptureSnapshotForSession,
    ...getRuntimeBindings(),
  });

  const error = expectInvalidArgs(response);
  expect(error.message).toMatch(/--settle-quiet requires --settle/);
});

test('orphaned or invalid --settle-ignore is rejected before dispatch', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'settle-ignore-guard';
  seedSession(sessionName, sessionStore);
  mockCommandDispatch({ snapshots: [BEFORE_NODES] });
  const press = (flags: CommandFlags) =>
    handleInteractionCommands({
      createCommandSurface: settlingSurface,
      req: {
        token: 't',
        session: sessionName,
        command: 'press',
        positionals: ['label=Continue'],
        flags,
      },
      sessionName,
      sessionStore,
      contextFromFlags,
      captureSnapshotForSession: mockCaptureSnapshotForSession,
      ...getRuntimeBindings(),
    });

  const orphaned = await press({ settleIgnore: 'id="countdown_pill"' });
  expect(expectInvalidArgs(orphaned).message).toMatch(/--settle-ignore requires --settle/);
  expect(legacyDispatchCapture).not.toHaveBeenCalled();
  expect(mockCaptureSnapshotForSession).not.toHaveBeenCalled();

  const invalid = await press({ settle: true, settleIgnore: 'unknown="countdown_pill"' });
  expect(expectInvalidArgs(invalid).message).toMatch(/invalid --settle-ignore selector/i);
  expect(legacyDispatchCapture).not.toHaveBeenCalled();
  expect(mockCaptureSnapshotForSession).not.toHaveBeenCalled();
});

test('press --settle --settle-ignore settles over a ticking volatile node end to end', async () => {
  const sessionStore = makeSessionStore();
  const realSurface: CreateDaemonCommandSurface = async (config) => {
    let elapsedMs = 0;
    return createCommandSurfaceAgentDevice({
      ...config,
      clock: {
        now: () => elapsedMs,
        sleep: async (ms) => {
          elapsedMs += ms;
        },
      },
    });
  };
  const runPress = async (sessionName: string, flags: CommandFlags) => {
    seedSession(sessionName, sessionStore);
    let snapshotCalls = 0;
    legacyDispatchCapture.mockImplementation(async (_device, command) => {
      if (command !== 'snapshot') return {};
      snapshotCalls += 1;
      const nodes =
        snapshotCalls === 1
          ? BEFORE_NODES
          : [
              ...AFTER_NODES,
              {
                index: 9,
                parentIndex: 0,
                type: 'StaticText',
                identifier: 'countdown_pill',
                label: `04:${String(61 - snapshotCalls).padStart(2, '0')} left`,
                rect: { x: 10, y: 120, width: 100, height: 24 },
                hittable: false,
              },
            ];
      return { nodes, backend: 'xctest', producer: 'apple-runner' };
    });
    return await handleInteractionCommands({
      createCommandSurface: realSurface,
      req: {
        token: 't',
        session: sessionName,
        command: 'press',
        positionals: ['label=Continue'],
        flags,
      },
      sessionName,
      sessionStore,
      contextFromFlags,
      captureSnapshotForSession: mockCaptureSnapshotForSession,
      ...getRuntimeBindings(),
    });
  };

  const withoutIgnore = expectOkData(
    await runPress('settle-ignore-e2e-without', { ...SETTLE_FLAGS }),
  ).settle as SettlePayload;
  expect(withoutIgnore.settled).toBe(false);
  expect(withoutIgnore.captures).toBeGreaterThanOrEqual(2);
  expect(withoutIgnore.diff).toBeUndefined();

  const withIgnore = expectOkData(
    await runPress('settle-ignore-e2e-with', {
      ...SETTLE_FLAGS,
      settleIgnore: 'id="countdown_pill"',
    }),
  ).settle as SettlePayload;
  expect(withIgnore.settled).toBe(true);
  expect(withIgnore.captures).toBeGreaterThanOrEqual(2);
  expect(
    withIgnore.diff?.lines.some((line) => line.kind === 'added' && /Welcome!/.test(line.text)),
  ).toBe(true);
  const storedNodes = sessionStore.get('settle-ignore-e2e-with')?.snapshot?.nodes ?? [];
  expect(storedNodes.some((node) => node.identifier === 'countdown_pill')).toBe(true);
  expect(storedNodes.some((node) => node.label === 'Welcome!')).toBe(true);
});

test('fill @ref --settle carries the settle payload on the ref wire shape', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'settle-fill';
  seedSession(sessionName, sessionStore);
  mockCommandDispatch({ snapshots: [AFTER_NODES, AFTER_NODES] });

  const response = await handleInteractionCommands({
    createCommandSurface: settlingSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'fill',
      positionals: ['@e2', 'hello'],
      flags: { ...SETTLE_FLAGS },
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    captureSnapshotForSession: mockCaptureSnapshotForSession,
    ...getRuntimeBindings(),
  });

  const data = expectOkData(response);
  const settle = data.settle as SettlePayload;
  expect(settle.settled).toBe(true);
  expect(typeof settle.refsGeneration).toBe('number');
});
