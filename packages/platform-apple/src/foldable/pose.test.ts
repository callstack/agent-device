import { beforeEach, expect, test, vi } from 'vitest';

const { FOLD_HELPER } = vi.hoisted(() => ({
  FOLD_HELPER: {
    setPose: vi.fn(),
    rotate: vi.fn(),
    pressHome: vi.fn(),
    readHingeAngle: vi.fn(),
    readPanelPayload: vi.fn(),
  },
}));

vi.mock('../core/display-inventory.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/display-inventory.ts')>();
  return { ...actual, queryAppleDisplayInventory: vi.fn() };
});
vi.mock('./fold-helper.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fold-helper.ts')>();
  return { ...actual, createFoldHelper: vi.fn(() => FOLD_HELPER) };
});
vi.mock('../core/config.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/config.ts')>()),
  // Distinct from the lit-panel read interval, so the poll tests tell the two apart.
  IOS_FOLD_PANEL_LAST_READ_MS: 1_000,
}));
vi.mock('@agent-device/host-kit/diagnostics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/diagnostics')>();
  return { ...actual, emitDiagnostic: vi.fn() };
});

import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  buildInventory,
  queryAppleDisplayInventory,
  type AppleDeviceDisplay,
  type AppleDisplayInventory,
} from '../core/display-inventory.ts';
import {
  IOS_FOLD_PANEL_LAST_READ_MS,
  IOS_FOLD_PANEL_READ_INTERVAL_MS,
  IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS,
  IOS_FOLD_POSE_READ_INTERVAL_MS,
  IOS_FOLD_POSE_SETTLE_ATTEMPTS,
} from '../core/config.ts';
import { createFoldHelper } from './fold-helper.ts';
import { setAppleFoldPose } from './pose.ts';

const mockInventory = vi.mocked(queryAppleDisplayInventory);
const mockHinge = FOLD_HELPER.readHingeAngle;
const mockCreateHelper = vi.mocked(createFoldHelper);
const mockSend = FOLD_HELPER.setPose;

const duo: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: '4F879835-4AB3-4046-B033-5AB769209DD4',
  name: 'iPhone Duo',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

function panel(overrides: Partial<AppleDeviceDisplay>): AppleDeviceDisplay {
  return {
    name: 'LCD',
    displayId: 1,
    power: 'lit',
    primary: true,
    widthPx: 1398,
    heightPx: 2034,
    pointScale: 3,
    currentOrientation: 'rot0',
    integrated: true,
    ...overrides,
  };
}

/** The two Duo panels as the panel table reports them, with `lit` naming the panel the pose lights. */
function duoInventory(lit: 'outer' | 'inner') {
  return buildInventory([
    panel({ power: lit === 'outer' ? 'lit' : 'dark' }),
    panel({
      name: 'LCD-1',
      displayId: 3,
      primary: false,
      power: lit === 'inner' ? 'lit' : 'dark',
      widthPx: 2007,
      heightPx: 2853,
      currentOrientation: 'rot90',
    }),
  ]);
}

/** Queues one hinge reading per attempt in the settle budget, ending with `last`. */
function queueBudgetReadings(fill: (index: number) => number, last: readonly number[]): void {
  const leading = IOS_FOLD_POSE_SETTLE_ATTEMPTS - last.length;
  for (let index = 0; index < leading; index += 1) mockHinge.mockResolvedValueOnce(fill(index));
  for (const angle of last) mockHinge.mockResolvedValueOnce(angle);
}

/** Runs one fold under fake timers: the lit-panel poll interval must not cost real time. */
async function foldOnFakeClock(input: Parameters<typeof setAppleFoldPose>[1]) {
  vi.useFakeTimers();
  try {
    const outcome = setAppleFoldPose(duo, input);
    await vi.advanceTimersByTimeAsync(
      IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS + IOS_FOLD_PANEL_READ_INTERVAL_MS,
    );
    return await outcome;
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  mockInventory.mockReset();
  mockHinge.mockReset();
  mockCreateHelper.mockClear();
  mockSend.mockReset();
  mockSend.mockResolvedValue(undefined);
});

test('sends the simulator HID pose and reports the pose the guest hinge read back', async () => {
  mockInventory
    .mockResolvedValueOnce(duoInventory('outer'))
    .mockResolvedValueOnce(duoInventory('inner'));
  // The first read catches the hinge mid-animation; the verifier polls until it settles.
  mockHinge.mockResolvedValueOnce(95.7).mockResolvedValueOnce(180);

  await expect(setAppleFoldPose(duo, { pose: 'open' })).resolves.toEqual({
    pose: 'open',
    hingeAngleDegrees: 180,
    screen: { display: 'LCD-1', coordinateSpace: 'native-panel', widthPt: 669, heightPt: 951 },
  });

  expect(mockInventory.mock.calls.map(([, options]) => options.source)).toEqual([
    undefined,
    'guest',
  ]);
  expect(mockSend).toHaveBeenCalledWith('open', undefined);
  expect(mockHinge).toHaveBeenCalledTimes(2);
  // Reads are spaced so two samples of a moving hinge cannot land together; the first is not delayed.
  // One helper serves the panel reads, the dispatch, and every hinge read: resolving it per read
  // would repeat its toolchain probe.
  expect(mockCreateHelper).toHaveBeenCalledTimes(1);
  expect(mockInventory.mock.calls.every(([, options]) => options.foldHelper === FOLD_HELPER)).toBe(
    true,
  );
  expect(mockHinge.mock.calls.map(([options]) => options?.windowMs)).toEqual([
    0,
    IOS_FOLD_POSE_READ_INTERVAL_MS,
  ]);
});

test('reports the closed outer panel in native points, not rotated to a snapshot viewport', async () => {
  // The outer panel is 1398x2034 px at scale 3, i.e. 466x678 native points; the pose must not
  // rotate that into the app window's shape, because a caller cannot place a tap from it.
  mockInventory
    .mockResolvedValueOnce(duoInventory('outer'))
    .mockResolvedValueOnce(duoInventory('outer'));
  mockHinge.mockResolvedValue(0);

  await expect(setAppleFoldPose(duo, { pose: 'closed' })).resolves.toEqual({
    pose: 'closed',
    hingeAngleDegrees: 0,
    screen: { display: 'LCD', coordinateSpace: 'native-panel', widthPt: 466, heightPt: 678 },
  });
});

test("reports native panel points regardless of the display's own currentOrientation", async () => {
  // The same inner panel (2007x2853 px at scale 3) with a portrait orientation tag still measures
  // 669x951: the report divides by point scale only and never swaps on `currentOrientation`.
  const rot0Inner = buildInventory([
    panel({ power: 'dark' }),
    panel({
      name: 'LCD-1',
      displayId: 3,
      primary: false,
      power: 'lit',
      widthPx: 2007,
      heightPx: 2853,
      currentOrientation: 'rot0',
    }),
  ]);
  mockInventory.mockResolvedValueOnce(duoInventory('inner')).mockResolvedValueOnce(rot0Inner);
  mockHinge.mockResolvedValue(180);

  const result = await setAppleFoldPose(duo, { pose: 'open' });
  expect(result.screen).toEqual({
    display: 'LCD-1',
    coordinateSpace: 'native-panel',
    widthPt: 669,
    heightPt: 951,
  });
});

test('omits the screen report when panel selection stays ambiguous, never inventing a viewport', async () => {
  // Two lit panels make the inventory ambiguous, so the panel read refuses to name one; the pose is
  // still verified but carries no `screen` rather than guessing the app viewport.
  const bothLit = buildInventory([panel({}), panel({ name: 'LCD-1', displayId: 3 })]);
  expect(bothLit.ambiguous).toBe(true);
  mockInventory.mockResolvedValue(bothLit);
  mockHinge.mockResolvedValue(180);

  await expect(foldOnFakeClock({ pose: 'open' })).resolves.toEqual({
    pose: 'open',
    hingeAngleDegrees: 180,
  });
});

test.each([
  ['open', 180, 'outer', 'inner', { display: 'LCD-1', widthPt: 669, heightPt: 951 }],
  ['closed', 0, 'inner', 'outer', { display: 'LCD', widthPt: 466, heightPt: 678 }],
] as const)(
  'fold %s waits past a first panel read that still names the panel lit before the fold',
  async (pose, angle, before, after, screen) => {
    mockInventory
      .mockResolvedValueOnce(duoInventory(before))
      .mockResolvedValueOnce(duoInventory(before))
      .mockResolvedValueOnce(duoInventory(after));
    mockHinge.mockResolvedValue(angle);

    await expect(foldOnFakeClock({ pose })).resolves.toEqual({
      pose,
      hingeAngleDegrees: angle,
      screen: { ...screen, coordinateSpace: 'native-panel' },
    });
    expect(mockInventory).toHaveBeenCalledTimes(3);
  },
);

test('fold closed reports the outer panel while the inner backlight is still on', async () => {
  // Measured on iPhone Duo (iOS 27.2): after closing, the inner panel reports a lit backlight for
  // 3-4 s while it captures black, so the table is ambiguous but the outer panel already shows content.
  const bothLit = buildInventory([
    panel({}),
    panel({ name: 'LCD-1', displayId: 3, primary: false }),
  ]);
  expect(bothLit.ambiguous).toBe(true);
  mockInventory.mockResolvedValueOnce(duoInventory('inner')).mockResolvedValue(bothLit);
  mockHinge.mockResolvedValue(0);

  await expect(foldOnFakeClock({ pose: 'closed' })).resolves.toEqual({
    pose: 'closed',
    hingeAngleDegrees: 0,
    screen: { display: 'LCD', coordinateSpace: 'native-panel', widthPt: 466, heightPt: 678 },
  });
  expect(mockInventory).toHaveBeenCalledTimes(2);
});

test('omits the screen when the panel lit before the fold is still lit at the deadline', async () => {
  // The hinge verified open, but the table never lit the inner panel: the outer panel is stale
  // evidence, so the pose is reported without a screen rather than with the pre-fold panel.
  mockInventory.mockResolvedValue(duoInventory('outer'));
  mockHinge.mockResolvedValue(180);

  await expect(foldOnFakeClock({ pose: 'open' })).resolves.toEqual({
    pose: 'open',
    hingeAngleDegrees: 180,
  });
  const panelReads = mockInventory.mock.calls.length - 1;
  expect(panelReads).toBe(
    (IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS - IOS_FOLD_PANEL_LAST_READ_MS) /
      IOS_FOLD_PANEL_READ_INTERVAL_MS +
      1,
  );
});

test('ends the timeout of every lit-panel read at the panel settle deadline', async () => {
  // Each read answers after 300 ms and still names the pre-fold panel, so the poll runs to its end.
  const reads: { startMs: number; timeoutMs: number }[] = [];
  mockInventory
    .mockResolvedValueOnce(duoInventory('outer'))
    .mockImplementation(async (_device, options) => {
      reads.push({ startMs: Date.now(), timeoutMs: options.timeoutMs! });
      await new Promise((resolve) => setTimeout(resolve, 300));
      return duoInventory('outer');
    });
  mockHinge.mockResolvedValue(180);

  await expect(foldOnFakeClock({ pose: 'open' })).resolves.not.toHaveProperty('screen');
  expect(reads.length).toBeGreaterThan(1);
  const pollStartMs = reads[0]!.startMs;
  // The last read starts early enough to answer, and every read's timeout ends at the deadline.
  expect(reads.at(-1)!.timeoutMs).toBeGreaterThanOrEqual(IOS_FOLD_PANEL_LAST_READ_MS);
  expect(reads.map(({ startMs, timeoutMs }) => startMs + timeoutMs - pollStartMs)).toEqual(
    reads.map(() => IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS),
  );
});

test('bounds a lit-panel read that starts after the panel settle deadline', async () => {
  // A stalled host moves the clock past the deadline while the poll sleeps before its next read.
  const timeouts: number[] = [];
  mockInventory
    .mockResolvedValueOnce(duoInventory('outer'))
    .mockImplementation(async (_device, options) => {
      timeouts.push(options.timeoutMs!);
      if (timeouts.length === 1) {
        setTimeout(() => vi.setSystemTime(Date.now() + IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS), 10);
      }
      return duoInventory('outer');
    });
  mockHinge.mockResolvedValue(180);

  await expect(foldOnFakeClock({ pose: 'open' })).resolves.not.toHaveProperty('screen');
  // A zero exec timeout would mean no timeout at all.
  expect(timeouts).toEqual([IOS_FOLD_PANEL_SETTLE_TIMEOUT_MS, 1]);
});

test.each<[string, AppleDisplayInventory]>([
  ['unresolved', { displays: [], multiScreen: false, ambiguous: false, unresolved: true }],
  [
    'reporting no measured panel power',
    buildInventory([
      panel({ power: 'unknown' }),
      panel({ name: 'LCD-1', displayId: 3, primary: false, power: 'unknown' }),
    ]),
  ],
])(
  'omits the screen after one read when the panel table is %s, without waiting',
  async (_label, table) => {
    // Neither table can ever show the panel switch, so a further read cannot help.
    mockInventory.mockResolvedValueOnce(duoInventory('outer')).mockResolvedValue(table);
    mockHinge.mockResolvedValue(180);

    await expect(foldOnFakeClock({ pose: 'open' })).resolves.toEqual({
      pose: 'open',
      hingeAngleDegrees: 180,
    });
    expect(mockInventory).toHaveBeenCalledTimes(2);
  },
);

test('sends half-open and reports it only once the hinge has stopped', async () => {
  mockInventory
    .mockResolvedValueOnce(duoInventory('inner'))
    .mockResolvedValueOnce(duoInventory('inner'));
  // A hinge on its way from open to Book sweeps through half-open angles; the live run read 175.1°
  // one stream after the press. Only the repeated 130° is the preset.
  mockHinge.mockResolvedValueOnce(175.1).mockResolvedValueOnce(130).mockResolvedValueOnce(130);

  await expect(setAppleFoldPose(duo, { pose: 'half-open' })).resolves.toMatchObject({
    pose: 'half-open',
    hingeAngleDegrees: 130,
    screen: { display: 'LCD-1', coordinateSpace: 'native-panel', widthPt: 669, heightPt: 951 },
  });
  expect(mockSend).toHaveBeenCalledWith('half-open', undefined);
  expect(mockHinge).toHaveBeenCalledTimes(3);
});

test('refuses half-open when the hinge was observed there but never came to rest', async () => {
  mockInventory.mockResolvedValueOnce(duoInventory('inner'));
  queueBudgetReadings((index) => 175 - index * 5, [120, 90]);

  // Every read classifies as half-open, so the requested category was observed; what is missing is
  // a hinge that stopped.
  const failure = await setAppleFoldPose(duo, { pose: 'half-open' }).catch(
    (error: unknown) => error,
  );
  expect(failure).toMatchObject({
    code: 'COMMAND_FAILED',
    details: expect.objectContaining({
      reason: 'fold-pose-unsettled',
      requestedPose: 'half-open',
      observedPose: 'half-open',
      hingeAngleDegrees: 90,
      previousHingeAngleDegrees: 120,
    }),
  });
  // The observed pose refutes a claim that the pose was never reached, so the refusal may only say
  // the hinge did not come to rest inside it.
  expect((failure as Error).message).toContain('did not settle');
  expect((failure as Error).message).not.toContain('did not reach');
  expect(mockHinge).toHaveBeenCalledTimes(IOS_FOLD_POSE_SETTLE_ATTEMPTS);
  // A refused pose never reaches the capture-path panel read.
  expect(mockInventory).toHaveBeenCalledTimes(1);
});

test('refuses half-open when consecutive readings only straddle the open boundary', async () => {
  mockInventory.mockResolvedValueOnce(duoInventory('inner'));
  // 179° is `open` and 178.8° is `half-open`, yet they differ by 0.2°. Numerical proximity across a
  // category boundary is not two readings of a hinge that came to rest inside the requested pose.
  queueBudgetReadings(() => 180, [179, 178.8]);

  await expect(setAppleFoldPose(duo, { pose: 'half-open' })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: expect.objectContaining({
      reason: 'fold-pose-unsettled',
      requestedPose: 'half-open',
      observedPose: 'half-open',
      hingeAngleDegrees: 178.8,
      previousHingeAngleDegrees: 179,
    }),
  });
  expect(mockHinge).toHaveBeenCalledTimes(IOS_FOLD_POSE_SETTLE_ATTEMPTS);
  expect(mockInventory).toHaveBeenCalledTimes(1);
});

test('refuses half-open as unverified when the last reading is another pose', async () => {
  mockInventory.mockResolvedValueOnce(duoInventory('inner'));
  queueBudgetReadings((index) => 170 - index * 5, [180]);

  await expect(setAppleFoldPose(duo, { pose: 'half-open' })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: expect.objectContaining({
      reason: 'fold-pose-unverified',
      requestedPose: 'half-open',
      observedPose: 'open',
      hingeAngleDegrees: 180,
    }),
  });
  expect(mockInventory).toHaveBeenCalledTimes(1);
});

test('refuses the pose when the hinge never reaches it, naming what the simulator still reports', async () => {
  mockInventory.mockResolvedValueOnce(duoInventory('inner'));
  mockHinge.mockResolvedValue(180);

  await expect(setAppleFoldPose(duo, { pose: 'closed' })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: expect.objectContaining({
      reason: 'fold-pose-unverified',
      requestedPose: 'closed',
      observedPose: 'open',
      hingeAngleDegrees: 180,
    }),
  });
  expect(mockHinge).toHaveBeenCalledTimes(IOS_FOLD_POSE_SETTLE_ATTEMPTS);
});

test('reports closed on one reading at the end stop, without waiting for a second one', async () => {
  mockInventory
    .mockResolvedValueOnce(duoInventory('outer'))
    .mockResolvedValueOnce(duoInventory('outer'));
  // 95.7° is the hinge mid-sweep toward closed; 0.4° is the end stop, and an end stop needs no
  // confirmation. Routing `closed` through the half-open settle rule would want another read.
  mockHinge.mockResolvedValueOnce(95.7).mockResolvedValueOnce(0.4);

  await expect(setAppleFoldPose(duo, { pose: 'closed' })).resolves.toMatchObject({
    pose: 'closed',
    hingeAngleDegrees: 0.4,
  });
  expect(mockHinge).toHaveBeenCalledTimes(2);
});

test('refuses before reading the hinge at all when the request is already cancelled', async () => {
  const controller = new AbortController();
  controller.abort(new DOMException('request cancelled', 'AbortError'));
  mockInventory.mockResolvedValueOnce(duoInventory('inner'));

  await expect(
    setAppleFoldPose(duo, { pose: 'half-open' }, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(mockHinge).not.toHaveBeenCalled();
});

test('propagates a cancellation raised by a hinge read and stops polling', async () => {
  const controller = new AbortController();
  mockInventory.mockResolvedValueOnce(duoInventory('inner'));
  mockHinge.mockImplementation(async () => {
    const cancelled = new DOMException('request cancelled', 'AbortError');
    controller.abort(cancelled);
    throw cancelled;
  });

  await expect(
    setAppleFoldPose(duo, { pose: 'half-open' }, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(mockHinge).toHaveBeenCalledTimes(1);
});

test('refuses a single-panel simulator before sending anything', async () => {
  mockInventory.mockResolvedValueOnce(buildInventory([panel({})]));

  await expect(
    setAppleFoldPose({ ...duo, name: 'iPhone 17' }, { pose: 'open' }),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: expect.objectContaining({ reason: 'single-panel-device' }),
  });
  expect(mockSend).not.toHaveBeenCalled();
  expect(mockHinge).not.toHaveBeenCalled();
});

test('refuses a physical device and an unreadable display table before sending anything', async () => {
  await expect(
    setAppleFoldPose({ ...duo, kind: 'device' }, { pose: 'open' }),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
  });
  mockInventory.mockResolvedValueOnce({
    displays: [],
    multiScreen: false,
    ambiguous: false,
    unresolved: true,
  });
  await expect(setAppleFoldPose(duo, { pose: 'open' })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: expect.objectContaining({ hint: expect.stringContaining('displays') }),
  });
  expect(mockSend).not.toHaveBeenCalled();
});

test('a stable half-open angle cannot satisfy a different final keyframe angle', async () => {
  mockInventory.mockResolvedValue(duoInventory('inner'));
  mockHinge.mockResolvedValue(130);
  await expect(
    setAppleFoldPose(duo, {
      keyframes: [
        { atMs: 0, angle: 0 },
        { atMs: 5000, angle: 100 },
      ],
    }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'fold-angle-unverified', targetAngleDegrees: 100, hingeAngleDegrees: 130 },
  });
});

test('reports a custom final angle only after it reaches and holds that angle', async () => {
  mockInventory.mockResolvedValue(duoInventory('inner'));
  mockHinge.mockResolvedValueOnce(130).mockResolvedValueOnce(100).mockResolvedValueOnce(100);
  const keyframes = [
    { atMs: 0, angle: 0 },
    { atMs: 5000, angle: 100 },
  ];
  await expect(setAppleFoldPose(duo, { keyframes })).resolves.toMatchObject({
    pose: 'half-open',
    hingeAngleDegrees: 100,
  });
  expect(mockSend).toHaveBeenCalledWith(keyframes, undefined);
});

test.each([
  [1.3, 0.9, 'closed'],
  [178.7, 179.1, 'open'],
  [0.8, 1.2, 'half-open'],
])(
  'custom target %s accepts stable readback %s across a category boundary',
  async (target, observed, pose) => {
    mockInventory.mockResolvedValue(duoInventory('inner'));
    mockHinge.mockResolvedValue(Number(observed));
    await expect(
      setAppleFoldPose(duo, {
        keyframes: [
          { atMs: 0, angle: 100 },
          { atMs: 100, angle: Number(target) },
        ],
      }),
    ).resolves.toMatchObject({ pose, hingeAngleDegrees: observed });
    expect(mockHinge).toHaveBeenCalledTimes(2);
    // Panels were measured only at the named poses, so a custom final angle reads the panel once
    // and reports the measured panel without requiring the one a named pose lights.
    expect(mockInventory).toHaveBeenCalledTimes(2);
  },
);

test('reports a dispatched but unverifiable pose when the first hinge read returns no sample', async () => {
  mockInventory
    .mockResolvedValueOnce(duoInventory('outer'))
    .mockResolvedValueOnce(duoInventory('inner'));
  mockHinge.mockRejectedValue(
    new AppError('COMMAND_FAILED', 'The simulator reported no hinge angle sample', {
      reason: 'fold-hinge-angle-no-sample',
    }),
  );

  await expect(setAppleFoldPose(duo, { pose: 'open' })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: expect.objectContaining({
      reason: 'fold-pose-dispatched-unverified',
      requestedPose: 'open',
      screen: { display: 'LCD-1', coordinateSpace: 'native-panel', widthPt: 669, heightPt: 951 },
    }),
  });
  expect(mockSend).toHaveBeenCalledWith('open', undefined);
  expect(mockHinge).toHaveBeenCalledTimes(1);
});

test('does not rewrite other hinge read failures as dispatched-unverified', async () => {
  mockInventory.mockResolvedValueOnce(duoInventory('inner'));
  mockHinge.mockRejectedValue(new AppError('COMMAND_FAILED', 'simctl spawn wedged'));

  await expect(setAppleFoldPose(duo, { pose: 'open' })).rejects.toMatchObject({
    details: expect.not.objectContaining({ reason: 'fold-pose-dispatched-unverified' }),
  });
});

test('keeps a mid-settle hinge read failure as the read failure, not a missing toolchain', async () => {
  mockInventory.mockResolvedValueOnce(duoInventory('inner'));
  mockHinge.mockResolvedValueOnce(100).mockRejectedValueOnce(
    new AppError('COMMAND_FAILED', 'The simulator reported no hinge angle sample', {
      reason: 'fold-hinge-angle-no-sample',
    }),
  );

  await expect(setAppleFoldPose(duo, { pose: 'half-open' })).rejects.toMatchObject({
    details: expect.objectContaining({ reason: 'fold-hinge-angle-no-sample' }),
  });
});

test('omits the screen from the dispatched-unverified refusal when no panel is lit', async () => {
  const noneLit = buildInventory([
    panel({ power: 'dark' }),
    panel({ name: 'LCD-1', displayId: 3, primary: false, power: 'dark' }),
  ]);
  mockInventory.mockResolvedValueOnce(duoInventory('outer')).mockResolvedValueOnce(noneLit);
  mockHinge.mockRejectedValue(
    new AppError('COMMAND_FAILED', 'The simulator reported no hinge angle sample', {
      reason: 'fold-hinge-angle-no-sample',
      stderr: "Unknown option '--device'",
    }),
  );

  const failure = await setAppleFoldPose(duo, { pose: 'open' }).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    details: {
      reason: 'fold-pose-dispatched-unverified',
      hingeReadFailure: { stderr: "Unknown option '--device'" },
    },
  });
  expect((failure as AppError).details).not.toHaveProperty('screen');
});
