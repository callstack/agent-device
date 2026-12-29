import { expect, test, vi } from 'vitest';
import {
  countDiagnosticEventsByPhase,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { simulatorAddressFor } from './core/simctl.ts';
import { createLaunchObservationProbe } from './snapshot-observability.ts';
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
  waitForFullScreen?: (device: DeviceInfo) => boolean,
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
    waitForFullScreen,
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

test('an ownership miss after an AX-server miss shrinks the deadline to the ownership window', async () => {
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
});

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

test.each([
  { enabled: true, settles: true, expected: 'observable', elapsed: 150 },
  { enabled: true, settles: false, expected: 'unobservable', elapsed: 1000 },
  { enabled: false, settles: true, expected: 'probe-failed', elapsed: 0 },
])(
  'launch window check $expected after $elapsed ms',
  async ({ enabled, settles, expected, elapsed }) => {
    let now = 0;
    const { observe } = probe(
      [failed('app-window-not-full-screen'), ...(settles ? [acquired()] : [])],
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
      undefined,
      () => enabled,
    );
    expect(await observe.awaitObservable(simulator, 'com.example.app', signal())).toMatchObject({
      observation: expected,
    });
    expect(now).toBe(elapsed);
  },
);

test.each([true, false])(
  'native iPhone waits for cold foreground ownership, settles=%s',
  async (settles) => {
    let now = 0;
    const { observe } = probe(
      [...Array(15).fill(failed('foreground-owner-unverified')), ...(settles ? [acquired()] : [])],
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
      undefined,
      () => true,
    );
    expect(
      (await observe.awaitObservable(simulator, 'com.apple.Preferences', signal())).observation,
    ).toBe(settles ? 'observable' : 'unobservable');
    expect(now).toBe(settles ? 2250 : 3000);
  },
);
