import { test, expect, vi, beforeEach } from 'vitest';
import { attachRefs } from '@agent-device/kernel/snapshot';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import { activateCompleteRefFrame } from '../../../core/ref-frame.ts';
import {
  installInteractorSnapshotResolution,
  mockInteractorSnapshot,
} from '../../../__tests__/support/interactor-resolution-fixture.ts';
import {
  createTouchCommandSurface,
  touchCreateCommandSurface,
} from '../../../__tests__/support/touch-command-surface-fake.ts';
import {
  getRuntimeBindings,
  mockTapPoint,
  resetGetRuntimeFixture,
} from '../../__tests__/interaction-get-runtime-fixture.ts';
import { contextFromFlags, makeAndroidSession } from './__tests__/interaction-touch-fixtures.ts';
import { handleInteractionCommands } from '../index.ts';

// The Android ref-refresh capture a @ref mutation takes before dispatch: when
// it runs, what it may not retarget, and the comparison-safe baseline it hands
// finalization when the refresh fails.

vi.mock('@agent-device/platform-android/mechanics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/platform-android/mechanics')>();
  return {
    ...actual,
    getAndroidScreenSize: vi.fn(async () => ({ width: 1344, height: 2992 })),
    getAndroidAppState: vi.fn(async () => ({})),
    getAndroidBlockingDialogObservation: vi.fn(async () => ({ status: 'clear' }) as const),
  };
});

import {
  getAndroidAppState,
  getAndroidBlockingDialogObservation,
  getAndroidScreenSize,
} from '@agent-device/platform-android/mechanics';
const mockGetAndroidAppState = vi.mocked(getAndroidAppState);
const mockGetAndroidBlockingDialogObservation = vi.mocked(getAndroidBlockingDialogObservation);
const mockGetAndroidScreenSize = vi.mocked(getAndroidScreenSize);

beforeEach(() => {
  resetGetRuntimeFixture();
  mockGetAndroidAppState.mockReset();
  mockGetAndroidAppState.mockResolvedValue({});
  mockGetAndroidBlockingDialogObservation.mockReset();
  mockGetAndroidBlockingDialogObservation.mockResolvedValue({ status: 'clear' });
  mockGetAndroidScreenSize.mockReset();
  mockGetAndroidScreenSize.mockResolvedValue({ width: 1344, height: 2992 });
  installInteractorSnapshotResolution();
  mockInteractorSnapshot.mockReset();
});

test('press @ref refreshes Android snapshot when freshness tracking is active', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-fresh-ref-refresh';
  const session = makeAndroidSession(sessionName);
  session.snapshot = {
    nodes: attachRefs([
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Continue',
        rect: { x: 0, y: 0, width: 40, height: 40 },
        enabled: true,
        hittable: true,
      },
    ]),
    createdAt: Date.now(),
    backend: 'android',
    comparisonSafe: true,
  };
  session.androidSnapshotFreshness = {
    action: 'press',
    markedAt: Date.now(),
    baselineCount: 1,
    baselineContent: ['Continue'],
    routeComparable: false,
  };
  sessionStore.publish(sessionName, session);

  mockInteractorSnapshot.mockResolvedValue({
    nodes: [
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Continue',
        rect: { x: 100, y: 200, width: 80, height: 40 },
        enabled: true,
        hittable: true,
      },
    ],
    backend: 'android',
    producer: 'android-uiautomator',
  });

  const response = await handleInteractionCommands({
    createCommandSurface: touchCreateCommandSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['@e1', 'Continue'],
      flags: {},
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    ...getRuntimeBindings(),
  });

  expect(response?.ok).toBe(true);
  expect(mockInteractorSnapshot).toHaveBeenCalledTimes(1);
  expect(mockInteractorSnapshot.mock.calls[0]?.[0].options).toMatchObject({
    interactiveOnly: true,
  });
  expect(mockTapPoint).toHaveBeenCalledWith(expect.objectContaining({ point: { x: 140, y: 220 } }));
  expect(sessionStore.get(sessionName)?.androidSnapshotFreshness).toMatchObject({
    action: 'press',
    baselineCount: 1,
    routeComparable: true,
  });
});

// A converged settle: it captures through the daemon, stores that tree, and reports the diff.
const convergingSurface = createTouchCommandSurface({
  observeSettle: async ({ settle, capture }) => {
    await capture();
    return {
      settled: true,
      waitedMs: 0,
      captures: 2,
      quietMs: settle.quietMs ?? 0,
      timeoutMs: settle.timeoutMs ?? 0,
      diff: { summary: { additions: 0, removals: 0, unchanged: 1 }, lines: [] },
    };
  },
});

function continueCapture(missingRootWindowTypes: number[]) {
  return {
    nodes: [
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Continue',
        rect: { x: 100, y: 200, width: 80, height: 40 },
        enabled: true,
        hittable: true,
      },
    ],
    backend: 'android' as const,
    producer: 'android-uiautomator' as const,
    androidSnapshot: {
      backend: 'android-helper' as const,
      cacheInvalidated: true,
      rootPresent: true,
      helperTruncated: false,
      missingRootWindowTypes,
    },
  };
}

// The resolution capture always carries the opposite proof, so only the settled capture decides.
test.each([
  { capture: 'proved fresh', outcome: 'retires', resolved: [2], settled: [], window: undefined },
  {
    capture: 'missing a window root',
    outcome: 'keeps',
    resolved: [],
    settled: [2],
    window: expect.objectContaining({ action: 'press' }),
  },
])(
  'press --settle converged on a capture $capture $outcome the freshness window',
  async ({ resolved, settled, window }) => {
    const sessionStore = makeSessionStore();
    const sessionName = 'android-settle-freshness';
    sessionStore.publish(sessionName, makeAndroidSession(sessionName));
    mockInteractorSnapshot
      .mockResolvedValueOnce(continueCapture(resolved))
      .mockResolvedValue(continueCapture(settled));

    const response = await handleInteractionCommands({
      createCommandSurface: convergingSurface,
      req: {
        token: 't',
        session: sessionName,
        command: 'press',
        positionals: ['label=Continue'],
        flags: { settle: true, settleQuietMs: 25, timeoutMs: 2_000 },
      },
      sessionName,
      sessionStore,
      contextFromFlags,
      ...getRuntimeBindings(),
    });

    expect(response?.ok).toBe(true);
    expect(mockInteractorSnapshot).toHaveBeenCalledTimes(2);
    expect(sessionStore.get(sessionName)?.androidSnapshotFreshness).toEqual(window);
  },
);

test('ADR 0014: Android freshness cannot retarget an admitted ref by positional coincidence', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-fresh-ref-no-retarget';
  const session = makeAndroidSession(sessionName);
  const frameTree = {
    nodes: attachRefs([
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Continue',
        rect: { x: 0, y: 0, width: 40, height: 40 },
        enabled: true,
        hittable: true,
      },
    ]),
    createdAt: Date.now(),
    backend: 'android' as const,
    comparisonSafe: true,
  };
  session.snapshot = frameTree;
  // ADR 0014: the authorized frame tree names WHICH node @e1 authorizes.
  activateCompleteRefFrame(session);
  session.androidSnapshotFreshness = {
    action: 'press',
    markedAt: Date.now(),
    baselineCount: 1,
    baselineContent: ['Continue'],
    routeComparable: false,
  };
  sessionStore.publish(sessionName, session);

  // The freshness refresh returns a DIFFERENT element at @e1's index — after
  // navigation the button at that position is now "Cancel", not "Continue".
  mockInteractorSnapshot.mockResolvedValue({
    nodes: [
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Cancel',
        rect: { x: 100, y: 200, width: 80, height: 40 },
        enabled: true,
        hittable: true,
      },
    ],
    backend: 'android',
    producer: 'android-uiautomator',
  });

  const response = await handleInteractionCommands({
    createCommandSurface: touchCreateCommandSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['@e1'],
      flags: {},
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    ...getRuntimeBindings(),
  });

  expect(response?.ok).toBe(true);
  // The identity at @e1 changed (Continue -> Cancel), so the refreshed
  // observation must NOT redefine the target: the press stays on the frame
  // node's coordinates (center of {0,0,40,40}), never the fresh (140, 220).
  expect(mockTapPoint).toHaveBeenCalledWith(expect.objectContaining({ point: { x: 20, y: 20 } }));
});

test('press @ref falls back to cached Android ref when freshness refresh fails', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-fresh-ref-refresh-failure';
  const session = makeAndroidSession(sessionName);
  session.snapshot = {
    nodes: attachRefs([
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Continue',
        rect: { x: 10, y: 20, width: 100, height: 40 },
        enabled: true,
        hittable: true,
      },
    ]),
    createdAt: Date.now(),
    backend: 'android',
    comparisonSafe: true,
  };
  session.androidSnapshotFreshness = {
    action: 'press',
    markedAt: Date.now(),
    baselineCount: 1,
    baselineContent: ['Continue'],
    routeComparable: true,
  };
  sessionStore.publish(sessionName, session);

  mockInteractorSnapshot.mockRejectedValueOnce(new Error('uiautomator timeout'));

  const response = await handleInteractionCommands({
    createCommandSurface: touchCreateCommandSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['@e1', 'Continue'],
      flags: {},
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    ...getRuntimeBindings(),
  });

  expect(response?.ok).toBe(true);
  expect(mockInteractorSnapshot).toHaveBeenCalledTimes(1);
  expect(mockTapPoint).toHaveBeenCalledWith(expect.objectContaining({ point: { x: 60, y: 40 } }));
  expect(sessionStore.get(sessionName)?.androidSnapshotFreshness).toMatchObject({
    action: 'press',
    baselineCount: 1,
    routeComparable: true,
  });
});

test('coordinate press preserves Android route freshness from last comparable snapshot', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-coordinate-freshness-baseline';
  const session = makeAndroidSession(sessionName);
  const comparableSnapshot = {
    nodes: attachRefs([
      {
        index: 0,
        type: 'android.widget.ScrollView',
        label: 'Albums',
        rect: { x: 0, y: 0, width: 400, height: 700 },
      },
      {
        index: 1,
        type: 'android.widget.Button',
        label: 'Go to Contacts',
        rect: { x: 16, y: 120, width: 160, height: 48 },
        enabled: true,
        hittable: true,
      },
    ]),
    createdAt: Date.now(),
    backend: 'android' as const,
    comparisonSafe: true,
  };
  session.lastComparisonSafeSnapshot = comparableSnapshot;
  session.snapshot = {
    nodes: attachRefs([
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Go to Contacts',
        rect: { x: 16, y: 120, width: 160, height: 48 },
        enabled: true,
        hittable: true,
      },
    ]),
    createdAt: Date.now(),
    backend: 'android',
    comparisonSafe: false,
  };
  sessionStore.publish(sessionName, session);

  const response = await handleInteractionCommands({
    createCommandSurface: touchCreateCommandSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['96', '144'],
      flags: {},
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    ...getRuntimeBindings(),
  });

  expect(response?.ok).toBe(true);
  expect(sessionStore.get(sessionName)?.androidSnapshotFreshness).toMatchObject({
    action: 'press',
    baselineCount: 2,
    baselineSignatures: expect.any(Array),
    routeComparable: true,
  });
});
