import { afterEach, expect, test, vi } from 'vitest';
import {
  countDiagnosticEventsByPhase,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { simulatorAddressFor } from './core/simctl.ts';
import { setAppleRunnerHostEnvironment } from './core/runner-owner-state.ts';
import {
  CONFIRMATION_PRESENTATION_WINDOW_MS,
  createLaunchObservationProbe,
} from './snapshot-observability.ts';
import type {
  SnapshotSourceFailure,
  SnapshotSourceOutcome,
} from '@agent-device/capture-kit/snapshot-source-channel';
import type { SimulatorSnapshotTarget } from './snapshot-target.ts';

const simulator = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'sim-1',
  name: 'iPhone',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
} as const satisfies DeviceInfo;

const target = {
  simulator: simulatorAddressFor(simulator),
  runtime: 'iOS 26.0',
  pid: 42,
  generation: '42:launch-a',
  targetId: `${simulator.id}:com.example.app`,
  processStartTime: 'Sat Sep  6 09:00:00 2026',
} as const;

const failed = (
  code: string,
  kind: SnapshotSourceFailure['kind'] = 'unsupported',
): SnapshotSourceOutcome => ({
  stage: 'failed',
  failure: { kind, code },
});
const acquired = (): SnapshotSourceOutcome => ({
  stage: 'acquired',
  acquisition: {
    producer: 'simulator-ax-bridge',
    intent: 'full',
    nodes: [],
    residue: [],
  } as unknown as Extract<SnapshotSourceOutcome, { stage: 'acquired' }>['acquisition'],
});

function probe(
  outcomes: readonly SnapshotSourceOutcome[],
  clock: { now(): number; sleep(ms: number): Promise<void> },
  isBridgeDisabled: (probed: SimulatorSnapshotTarget) => boolean = () => false,
) {
  let index = 0;
  const acquire = vi.fn(async () => outcomes[Math.min(index++, outcomes.length - 1)]!);
  const sleep = vi.fn(clock.sleep);
  const gate = vi.fn(isBridgeDisabled);
  const observe = createLaunchObservationProbe({
    source: { acquire, close: async () => {} },
    resolveTarget: async () => target,
    clock: { now: clock.now, sleep },
    isBridgeDisabled: gate,
  });
  return { observe, acquire, sleep, gate };
}

test.for([
  ['an iPhone Simulator', simulator],
  ['an iPad Simulator', { ...simulator, appleOs: 'ipados' as const, name: 'iPad' }],
] as const)(
  'a launched app on %s is observable as soon as the bridge publishes it',
  async ([_name, device]) => {
    const { observe, acquire, sleep } = probe([acquired()], {
      now: () => 0,
      sleep: async () => {},
    });
    await expect(observe.awaitObservable(device, 'com.example.app', signal())).resolves.toEqual({
      observation: 'observable',
    });
    expect(acquire).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  },
);

test('a missing AX server is re-read inside its window until it registers', async () => {
  let now = 0;
  const { observe, acquire } = probe(
    [
      failed('application-server-unavailable', 'transport-failure'),
      failed('application-server-unavailable', 'transport-failure'),
      acquired(),
    ],
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  await expect(observe.awaitObservable(simulator, 'com.example.app', signal())).resolves.toEqual({
    observation: 'observable',
  });
  expect(acquire).toHaveBeenCalledTimes(3);
});

test('a cold bridge can register after the wrong-owner window', async () => {
  let now = 0;
  const { observe } = probe(
    [
      ...Array(11).fill(failed('foreground-owner-unavailable')),
      failed('automation-mode-unavailable'),
      acquired(),
    ],
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  await expect(observe.awaitObservable(simulator, 'com.example.app', signal())).resolves.toEqual({
    observation: 'observable',
  });
  expect(now).toBe(1_800);
});

test.for([
  ['automation-mode-unavailable', 3_000],
  ['foreground-owner-unavailable', 3_000],
  ['foreground-owner-unverified', 1_000],
  ['foreground-owner-changed', 1_000],
] as const)('empty owner reads cannot extend the %s deadline', async ([first, limit]) => {
  let now = 0;
  const { observe } = probe([failed(first), failed('foreground-owner-unavailable')], {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  await expect(observe.awaitObservable(simulator, 'com.example.app', signal())).resolves.toEqual({
    observation: 'unobservable',
    proof: 'launch-transition',
  });
  expect(now).toBe(limit);
});

afterEach(() => setAppleRunnerHostEnvironment({ env: {}, cwd: process.cwd() }));

function enableNativeMode() {
  setAppleRunnerHostEnvironment({
    env: { AGENT_DEVICE_IOS_SIMULATOR_NATIVE_ONLY: '1' },
    cwd: process.cwd(),
  });
}

test('a native launch waits for the app to take the foreground during registration', async () => {
  enableNativeMode();

  let now = 0;
  const { observe } = probe(
    [...Array(12).fill(failed('foreground-owner-unverified')), acquired()],
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  await expect(observe.awaitObservable(simulator, 'com.example.app', signal())).resolves.toEqual({
    observation: 'observable',
  });
  expect(now).toBe(1800);
});

test.each([false, true])(
  'an ownership miss after an AX-server miss shrinks the deadline (native mode %s)',
  async (native) => {
    if (native) enableNativeMode();
    // AX-server window (5 s) opens at t=0; the ownership miss at t=2 s must end the wait by t=3 s,
    // not at t=5 s, so a launch-time system dialog reaches the typed fallback quickly.
    let now = 0;
    let sleeps = 0;
    const { observe, acquire } = probe(
      [
        failed('application-server-unavailable', 'transport-failure'),
        failed('foreground-owner-unverified'),
      ],
      {
        now: () => now,
        sleep: async (ms) => {
          // The first poll lands 2 s later (a slow host); every later poll takes what it asked for.
          sleeps += 1;
          now += sleeps === 1 ? 2_000 : ms;
        },
      },
    );
    await expect(observe.awaitObservable(simulator, 'com.example.app', signal())).resolves.toEqual({
      observation: 'unobservable',
      proof: 'launch-transition',
    });
    expect(now).toBeGreaterThanOrEqual(3_000);
    expect(now).toBeLessThanOrEqual(3_150);
    expect(acquire.mock.calls.length).toBeGreaterThan(2);
  },
);

test('the last poll is capped to the remaining window', async () => {
  let now = 0;
  const sleeps: number[] = [];
  const { observe } = probe([failed('foreground-owner-unverified')], {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
  await observe.awaitObservable(simulator, 'com.example.app', signal());
  expect(Math.max(...sleeps)).toBeLessThanOrEqual(150);
  expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(1_000);
});

test.each(['bridge-disconnected', 'continuation-budget-exhausted', 'snapshot-tree-malformed'])(
  'a %s failure ends the launch wait at once as a failed probe, not an unreadable app',
  async (code) => {
    const { observe, acquire, sleep } = probe([failed(code, 'transport-failure'), acquired()], {
      now: () => 0,
      sleep: async () => {},
    });
    await expect(observe.awaitObservable(simulator, 'com.example.app', signal())).resolves.toEqual({
      observation: 'probe-failed',
      failure: { source: 'bridge', kind: 'transport-failure', code },
    });
    expect(acquire).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  },
);

/** A clock that only sleeping moves, so a wait's length is the time it slept. */
function sleepingClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

test('an app in front is not observable while a confirmation that iOS still owes can cover it', async () => {
  const confirmationExpected = vi.fn(async () => true);
  const { observe } = probe(
    [acquired(), acquired(), acquired(), failed('foreground-owner-unverified')],
    sleepingClock(),
  );
  await expect(
    observe.awaitObservable(simulator, 'com.example.app', signal(), { confirmationExpected }),
  ).resolves.toEqual({ observation: 'unobservable', proof: 'launch-transition' });
  expect(confirmationExpected).toHaveBeenCalledOnce();
});

test('an expected confirmation that never appears costs one presentation window', async () => {
  const clock = sleepingClock();
  const { observe } = probe([acquired()], clock);
  await expect(
    observe.awaitObservable(simulator, 'com.example.app', signal(), {
      confirmationExpected: async () => true,
    }),
  ).resolves.toEqual({ observation: 'observable' });
  expect(clock.now()).toBe(CONFIRMATION_PRESENTATION_WINDOW_MS);
});

test('an app in front whose URL needs no confirmation is observable on the first read', async () => {
  const { observe, acquire, sleep } = probe([acquired()], sleepingClock());
  await expect(
    observe.awaitObservable(simulator, 'com.example.app', signal(), {
      confirmationExpected: async () => false,
    }),
  ).resolves.toEqual({ observation: 'observable' });
  expect(acquire).toHaveBeenCalledOnce();
  expect(sleep).not.toHaveBeenCalled();
});

test('a generation whose bridge circuit is open is a failed probe without a bridge round trip', async () => {
  const { observe, acquire, sleep, gate } = probe(
    [acquired()],
    { now: () => 0, sleep: async () => {} },
    () => true,
  );
  await expect(observe.awaitObservable(simulator, 'com.example.app', signal())).resolves.toEqual({
    observation: 'probe-failed',
    failure: { source: 'circuit' },
  });
  expect(gate).toHaveBeenCalledWith(target);
  expect(acquire).not.toHaveBeenCalled();
  expect(sleep).not.toHaveBeenCalled();
});

test('the skip is reported, so a live run can tell it from an unresolvable target', async () => {
  await withDiagnosticsScope({ command: 'open' }, async () => {
    const skipped = probe([acquired()], { now: () => 0, sleep: async () => {} }, () => true);
    await skipped.observe.awaitObservable(simulator, 'com.example.app', signal());
    expect(countDiagnosticEventsByPhase(['ios_launch_observation_skipped'])).toBe(1);
  });
  await withDiagnosticsScope({ command: 'open' }, async () => {
    const unresolvable = createLaunchObservationProbe({
      source: { acquire: vi.fn(), close: async () => {} },
      resolveTarget: async () => {
        throw new Error('no target');
      },
      clock: { now: () => 0, sleep: async () => {} },
      isBridgeDisabled: () => true,
    });
    await expect(
      unresolvable.awaitObservable(simulator, 'com.example.app', signal()),
    ).resolves.toMatchObject({ observation: 'probe-failed' });
    expect(countDiagnosticEventsByPhase(['ios_launch_observation_skipped'])).toBe(0);
  });
});

test.each([
  [
    'a discovery still running is joined until it answers',
    'simulator-target-discovery-pending',
    3,
    { observation: 'observable' },
  ],
  [
    'an app with no running process is unobservable at once',
    'simulator-target-unavailable',
    1,
    { observation: 'unobservable', proof: 'no-running-process' },
  ],
  [
    'a discovery that failed on its own deadline is a failed probe, which proves no process nothing',
    'simulator-target-timeout',
    1,
    {
      observation: 'probe-failed',
      failure: {
        source: 'target',
        code: 'COMMAND_FAILED',
        reason: 'simulator-target-timeout',
      },
    },
  ],
  [
    'any other resolution failure is a failed probe at once',
    'simulator-target-probe-failed',
    1,
    {
      observation: 'probe-failed',
      failure: {
        source: 'target',
        code: 'COMMAND_FAILED',
        reason: 'simulator-target-probe-failed',
      },
    },
  ],
])('%s', async (_name, reason, expectedResolutions, verdict) => {
  let resolutions = 0;
  const acquire = vi.fn(async () => acquired());
  const observe = createLaunchObservationProbe({
    source: { acquire, close: async () => {} },
    resolveTarget: async () => {
      resolutions += 1;
      if (resolutions < 3) {
        throw new AppError('COMMAND_FAILED', 'Unable to resolve the running iOS Simulator app.', {
          reason,
        });
      }
      return target;
    },
    clock: { now: () => 0, sleep: async () => {} },
    isBridgeDisabled: () => false,
  });
  await expect(observe.awaitObservable(simulator, 'com.example.app', signal())).resolves.toEqual(
    verdict,
  );
  expect(resolutions).toBe(expectedResolutions);
});

test.each([
  ['a physical iOS device', { ...simulator, kind: 'device' as const }],
  ['a physical iPad', { ...simulator, appleOs: 'ipados' as const, kind: 'device' as const }],
  ['a tvOS Simulator', { ...simulator, appleOs: 'tvos' as const, target: 'tv' as const }],
  ['a visionOS Simulator', { ...simulator, appleOs: 'visionos' as const }],
])('%s has no bridge and is not eligible', async (_name, device) => {
  const { observe, acquire, gate } = probe([acquired()], { now: () => 0, sleep: async () => {} });
  await expect(observe.awaitObservable(device, 'com.example.app', signal())).resolves.toEqual({
    observation: 'not-eligible',
  });
  expect(acquire).not.toHaveBeenCalled();
  expect(gate).not.toHaveBeenCalled();
});

function signal(): AbortSignal {
  return new AbortController().signal;
}
