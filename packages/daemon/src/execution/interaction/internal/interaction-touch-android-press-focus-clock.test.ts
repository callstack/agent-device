import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { attachRefs } from '@agent-device/kernel/snapshot';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { AppError, isRequestCanceledDetails } from '@agent-device/kernel/errors';
import type {
  AndroidObservationAdapter,
  AndroidObservationHost,
} from '@agent-device/contracts/android-observation';
import { createAndroidObservationAdapter } from '@agent-device/platform-android';
import { ANDROID_EMULATOR } from '@agent-device/test-kit';
import {
  clearRequestCanceled,
  markRequestCanceled,
  registerRequestAbort,
  throwIfRequestCanceled,
} from '@agent-device/host-kit/request';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import { touchCreateCommandSurface } from '../../../__tests__/support/touch-command-surface-fake.ts';
import {
  getRuntimeBindings,
  mockTapPoint,
  resetGetRuntimeFixture,
} from '../../__tests__/interaction-get-runtime-fixture.ts';
import { contextFromFlags, makeAndroidSession } from './__tests__/interaction-touch-fixtures.ts';
import { handleInteractionCommands } from '../index.ts';

// Reference harness for the press escape guard's shared post-dispatch focus read (#5211) against
// a destination that takes focus late (#5034). One controlled clock — vitest fake timers — drives
// both the simulated adb IO and any production timer, so a settle or re-read added to the route
// lands on the same timeline as the samples it would move. The measured timeline and arithmetic
// are recorded on #5034; the durable invariants run on main in
// interaction-touch-android-press-focus-reads.test.ts, and a verdict test for the guard's
// late-flip behavior belongs to the production fix that decides it.
//
// This file is not on main: it owns kernel/errors, and the mutation lane budgets the test files
// that own a kernel (MAX_MUTATION_TEST_SCOPE_FILES in scripts/mutation/modules.ts).

const APP = 'com.example.app';
const SETTINGS = 'com.android.settings';
const PERMISSION = 'com.google.android.permissioncontroller';

// Scripted round trips on the controlled clock: the read cadence carries the 60-80 ms poller
// cadence #5229 measured, and the tap carries the #5034 press-to-read gap.
const IO_MS = 70;
const TAP_MS = 90;

type ReadObservation = {
  phase: 'pre' | 'post';
  dump: string;
  /** When the focus sample was taken, ms from the tap dispatch; negative before it. */
  sampledAfterDispatchMs: number;
  /** When the dump round trip completed, ms from the tap dispatch. */
  completedAfterDispatchMs: number;
  /** The package the dump named. Absent: the dump printed no focused window. */
  printedPackage?: string;
};

type OutcomeObservation =
  | { kind: 'ok'; warning?: string }
  | { kind: 'refused'; code: string; details?: Record<string, unknown> };

type FocusClockEvidence = {
  reads: ReadObservation[];
  flips: { afterDispatchMs: number; toPackage: string }[];
  dispatches: number;
  outcome: OutcomeObservation;
};

type SampledRead = {
  phase: 'pre' | 'post';
  dump: string;
  sampledAtMs: number;
  completedAtMs: number;
  printedPackage?: string;
};

type FocusClockExperimentOptions = {
  deviceId: string;
  flip?: { afterDispatchMs: number; toPackage: string };
  /** The first post-dispatch blocking-dialog read prints no focused window, by call order. */
  muteFirstPostDispatchRead?: boolean;
  /**
   * Delays the first post-dispatch read by a timer on the same clock: the controlled stand-in
   * for a production settle.
   */
  delayFirstReadAfterDispatchMs?: number;
  /** The request id the dispatch cancels. */
  cancelRequestId?: string;
};

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The typed cancellation must already be in effect: a missing or untyped one fails the run. */
function assertTypedRequestCanceled(requestId: string) {
  let thrown: unknown;
  try {
    throwIfRequestCanceled(requestId);
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof AppError) || !isRequestCanceledDetails(thrown.details)) {
    throw new Error(`request ${requestId} carries no typed request cancellation`);
  }
}

async function runPressFocusClockExperiment(
  options: FocusClockExperimentOptions,
): Promise<FocusClockEvidence> {
  const sampled: SampledRead[] = [];
  const flips: { atMs: number; toPackage: string }[] = [];
  let dispatchAtMs: number | undefined;
  let dispatches = 0;
  // The one focus state: the flip timer updates it, every sample reads it.
  let focusedPackage = APP;
  let postReadsSeen = 0;
  let muting = false;
  let firstPostReadDelayed = false;

  const runAdb: AndroidObservationHost['runAdb'] = async (_device, args) => {
    if (!args.includes('dumpsys')) return { exitCode: 0, stdout: '', stderr: '' };
    const phase = dispatchAtMs === undefined ? 'pre' : 'post';
    if (
      phase === 'post' &&
      !firstPostReadDelayed &&
      options.delayFirstReadAfterDispatchMs !== undefined
    ) {
      firstPostReadDelayed = true;
      await sleepMs(options.delayFirstReadAfterDispatchMs);
    }
    const sampledAtMs = Date.now();
    const printedPackage = muting ? undefined : focusedPackage;
    const read: SampledRead = {
      phase,
      dump: args.join(' ').replace(/^shell /, ''),
      sampledAtMs,
      completedAtMs: sampledAtMs,
      ...(printedPackage ? { printedPackage } : {}),
    };
    sampled.push(read);
    await sleepMs(IO_MS);
    read.completedAtMs = Date.now();
    return {
      exitCode: 0,
      stdout: printedPackage
        ? `  mCurrentFocus=Window{a1b2c3 u0 ${printedPackage}/${printedPackage}.MainActivity}`
        : '',
      stderr: '',
    };
  };

  const base = createAndroidObservationAdapter({
    runAdb,
    readSnapshotNodes: async () => [],
    openApp: async () => undefined,
  });
  // The mute is by call order, not by time: the first post-dispatch blocking-dialog read prints
  // no focused window whatever clock a production settle adds before it.
  const observation: AndroidObservationAdapter = {
    ...base,
    readBlockingDialog: async (device) => {
      if (
        options.muteFirstPostDispatchRead === true &&
        dispatchAtMs !== undefined &&
        postReadsSeen === 0
      ) {
        muting = true;
      }
      try {
        return await base.readBlockingDialog(device);
      } finally {
        muting = false;
        if (dispatchAtMs !== undefined) postReadsSeen += 1;
      }
    },
  };

  mockTapPoint.mockImplementation(async () => {
    dispatches += 1;
    dispatchAtMs = Date.now();
    const flip = options.flip;
    if (flip) {
      setTimeout(() => {
        focusedPackage = flip.toPackage;
        flips.push({ atMs: Date.now(), toPackage: flip.toPackage });
      }, flip.afterDispatchMs);
    }
    if (options.cancelRequestId) {
      markRequestCanceled(options.cancelRequestId);
      assertTypedRequestCanceled(options.cancelRequestId);
    }
    await sleepMs(TAP_MS);
    return { pressed: true };
  });

  const sessionName = `focus-clock-${options.deviceId}`;
  const sessionStore = makeSessionStore();
  const session = makeAndroidSession(sessionName);
  session.appBundleId = APP;
  session.device = { ...ANDROID_EMULATOR, id: options.deviceId };
  session.snapshot = {
    nodes: attachRefs([
      {
        index: 0,
        type: 'android.widget.Button',
        label: 'Notifications',
        rect: { x: 16, y: 40, width: 120, height: 48 },
        enabled: true,
        hittable: true,
      },
    ]),
    createdAt: Date.now(),
    backend: 'android',
  };
  sessionStore.publish(sessionName, session);

  const pending: Promise<DaemonResponse | null> = handleInteractionCommands({
    createCommandSurface: touchCreateCommandSurface,
    req: {
      token: 't',
      session: sessionName,
      command: 'press',
      positionals: ['@e1'],
      flags: {},
      ...(options.cancelRequestId ? { meta: { requestId: options.cancelRequestId } } : {}),
    },
    sessionName,
    sessionStore,
    contextFromFlags,
    ...getRuntimeBindings(),
    androidObservation: observation,
  });
  // The outcome reader below owns the rejection; this only keeps the prime loop from tripping
  // the unhandled-rejection guard first.
  pending.catch(() => undefined);
  // One bounded advance loop: prime until the route's first clock timer exists, then run that
  // clock to exhaustion. A route stuck before its first observation fails by name, not by
  // timeout.
  for (let i = 0; i < 50 && vi.getTimerCount() === 0; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
  if (vi.getTimerCount() === 0) {
    throw new Error(
      'the press route scheduled no clock timer: stuck before its first focus observation',
    );
  }
  await vi.runAllTimersAsync();
  const outcome = await readOutcome(pending);

  return {
    reads: sampled.map(({ phase, dump, sampledAtMs, completedAtMs, printedPackage }) => ({
      phase,
      dump,
      sampledAfterDispatchMs: sampledAtMs - (dispatchAtMs ?? 0),
      completedAfterDispatchMs: completedAtMs - (dispatchAtMs ?? 0),
      ...(printedPackage ? { printedPackage } : {}),
    })),
    flips: flips.map(({ atMs, toPackage }) => ({
      afterDispatchMs: atMs - (dispatchAtMs ?? 0),
      toPackage,
    })),
    dispatches,
    outcome,
  };
}

async function readOutcome(pending: Promise<DaemonResponse | null>): Promise<OutcomeObservation> {
  try {
    const response = await pending;
    if (response === null) {
      // `press` always answers; a null here is a harness fault, not an outcome.
      throw new Error('handleInteractionCommands answered null for a press');
    }
    if (response.ok) {
      const warning = response.data?.warning;
      return typeof warning === 'string' ? { kind: 'ok', warning } : { kind: 'ok' };
    }
    return { kind: 'refused', code: response.error.code, details: response.error.details };
  } catch (error) {
    // A typed refusal is an outcome to record. Anything else must surface, not be recorded.
    if (!(error instanceof AppError)) throw error;
    return { kind: 'refused', code: error.code, details: error.details };
  }
}

/** Registers the request's abort slot and clears it after the run; the fixture cancels at dispatch. */
async function withRequestAbortRegistration<T>(
  requestId: string,
  run: () => Promise<T>,
): Promise<T> {
  const registration = registerRequestAbort(requestId);
  try {
    return await run();
  } finally {
    clearRequestCanceled(requestId, registration);
  }
}

beforeAll(async () => {
  // Warm every lazy module the press route loads under real timers: the router loads
  // interaction.ts, and the adapter loads its observation graph on the first read. A cold load
  // is real I/O that the fake clock cannot drive.
  await import('./interaction.ts');
  const warm = createAndroidObservationAdapter({
    runAdb: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    readSnapshotNodes: async () => [],
    openApp: async () => undefined,
  });
  await warm.readBlockingDialog(ANDROID_EMULATOR);
});

beforeEach(() => {
  resetGetRuntimeFixture();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test('an in-app press passes and every focus read names the app', async () => {
  const evidence = await runPressFocusClockExperiment({ deviceId: 'control' });

  expect(evidence.dispatches).toBe(1);
  expect(evidence.outcome.kind).toBe('ok');
  if (evidence.outcome.kind === 'ok') expect(evidence.outcome.warning).toBeUndefined();
  expect(evidence.reads.map((read) => read.printedPackage)).toEqual([APP, APP]);
});

test('a press that escaped before the shared read is refused with typed details', async () => {
  const evidence = await runPressFocusClockExperiment({
    deviceId: 'early-escape',
    flip: { afterDispatchMs: 30, toPackage: SETTINGS },
  });

  expect(evidence.dispatches).toBe(1);
  expect(evidence.outcome).toMatchObject({
    kind: 'refused',
    code: 'COMMAND_FAILED',
    details: { expectedPackage: APP, foregroundPackage: SETTINGS },
  });
});

test('an unknown shared sample leaves the guard reading the foreground itself', async () => {
  const evidence = await runPressFocusClockExperiment({
    deviceId: 'unknown-sample',
    flip: { afterDispatchMs: 30, toPackage: SETTINGS },
    muteFirstPostDispatchRead: true,
  });

  expect(evidence.dispatches).toBe(1);
  expect(evidence.outcome).toMatchObject({
    kind: 'refused',
    details: { expectedPackage: APP, foregroundPackage: SETTINGS },
  });
  const postReads = evidence.reads.filter((read) => read.phase === 'post');
  expect(postReads[0]?.printedPackage).toBeUndefined();
  expect(postReads.some((read) => read.printedPackage === SETTINGS)).toBe(true);
});

test('a permission dialog seen by the shared read warns instead of refusing', async () => {
  const evidence = await runPressFocusClockExperiment({
    deviceId: 'prompt-seen',
    flip: { afterDispatchMs: 30, toPackage: PERMISSION },
  });

  expect(evidence.dispatches).toBe(1);
  expect(evidence.outcome).toMatchObject({
    kind: 'ok',
    warning: expect.stringMatching(/permission dialog/),
  });
});

test('a canceled press dispatches its tap once and never replays it', async () => {
  const requestId = 'clock-canceled-press';
  await withRequestAbortRegistration(requestId, async () => {
    const evidence = await runPressFocusClockExperiment({
      deviceId: 'canceled',
      cancelRequestId: requestId,
    });
    // The fixture proves the typed cancellation was in effect at the dispatch itself.
    expect(evidence.dispatches).toBe(1);
    // The route still took its one shared post-dispatch read after the cancellation: skipping
    // the read on cancellation is a behavior change to decide, not a silent skip.
    expect(evidence.reads.filter((read) => read.phase === 'post')).toHaveLength(1);
    // The verdict stays observational: today the press route may answer `ok` after a
    // cancellation at the dispatch, and a typed cancellation refusal is the only other accepted
    // outcome. Any other error outcome is a failure.
    if (evidence.outcome.kind === 'refused') {
      expect(evidence.outcome.details?.reason).toBe('request_canceled');
    }
  });
});
