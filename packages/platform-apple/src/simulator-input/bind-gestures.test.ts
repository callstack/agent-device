import { expect, test } from 'vitest';
import { delivered, appBundleId, point, node, setup, gestureRefusal } from './bind.fixtures.ts';
import { sendSimulatorContact } from './contact.ts';

const viewport = { x: 0, y: 0, width: 390, height: 844 };
const path = {
  options: { appBundleId },
  plan: {
    topology: 'single',
    intent: 'pan',
    executionProfile: 'timed-pan',
    durationMs: 500,
    viewport,
    pointers: [
      {
        pointerId: 0,
        samples: [
          { offsetMs: 0, point },
          { offsetMs: 100, point },
          { offsetMs: 200, point: { x: 200, y: 120 } },
          { offsetMs: 500, point: { x: 200, y: 500 } },
        ],
      },
    ],
  },
} as const;

test('a native path retains each timed waypoint and lifts without scroll settling', async () => {
  const { gestureViewport, performTargetAuthoredDrag, captureForegroundOwner } = setup();
  expect(await gestureViewport({ options: path.options, scope: 'including-keyboard' })).toEqual(
    viewport,
  );
  await performTargetAuthoredDrag(path);
  expect(captureForegroundOwner).toHaveBeenCalledTimes(2);
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      expectedPid: 13,
      settledScroll: false,
      points: [
        { ...point, ms: 0 },
        { ...point, ms: 100 },
        { x: 200, y: 120, ms: 200 },
        { x: 200, y: 500, ms: 500 },
      ],
    }),
  );
});
test('a fling requires an unchanged app viewport with no system origin', async () => {
  const { performDirectionalFlingPlan: send, gestureViewport } = setup();
  const plan = {
    ...path.plan,
    intent: 'fling',
    executionProfile: 'endpoint-hold',
    pointers: [
      {
        pointerId: 0,
        samples: [
          { point, offsetMs: 0 },
          { point: { x: 200, y: 120 }, offsetMs: 500 },
        ],
      },
    ],
  } as const;
  await expect(gestureViewport({ ...path, scope: 'display' })).rejects.toMatchObject(
    gestureRefusal('A gesture requires a foreground app session.'),
  );
  await expect(send({ plan })).rejects.toMatchObject(
    gestureRefusal('A gesture requires a foreground app session.'),
  );
  await expect(send({ ...path, options: { appBundleId: 'dev.other' } })).rejects.toMatchObject(
    gestureRefusal('requires an app with the keyboard hidden'),
  );
  for (const [change, guard] of [
    [{ contactOrigin: 'screen-edge' }, 'Only in-app gestures'],
    [{ contactOrigin: 'split-view-divider' }, 'Only in-app gestures'],
    [{ durationMs: 501 }, 'timeline is invalid'],
    [{ viewport: { ...viewport, width: 380 } }, 'viewport changed'],
  ] as const)
    await expect(send({ ...path, plan: { ...plan, ...change } })).rejects.toMatchObject(
      gestureRefusal(guard),
    );
  expect(sendSimulatorContact).not.toHaveBeenCalled();
  await send({ ...path, plan });
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      points: [
        { ...point, ms: 0 },
        { x: 200, y: 120, ms: 600 },
      ],
    }),
  );
  expect(delivered).toHaveBeenCalledTimes(1);
  const atLimit = {
    ...plan,
    durationMs: 10000,
    pointers: [
      {
        pointerId: 0,
        samples: [
          { point, offsetMs: 0 },
          { point: { x: 200, y: 120 }, offsetMs: 10000 },
        ],
      },
    ],
  } as const;
  await send({ ...path, plan: atLimit });
  expect(sendSimulatorContact).toHaveBeenLastCalledWith(
    expect.objectContaining({
      points: [
        { ...point, ms: 0 },
        { x: 200, y: 120, ms: 10100 },
      ],
    }),
  );
});
test('an unproven keyboard state prevents contact even with a supplied viewport', async () => {
  const { performGesturePlan } = setup([node], undefined, { kind: 'absent' });
  await expect(performGesturePlan(path)).rejects.toMatchObject(
    gestureRefusal('requires an app with the keyboard hidden'),
  );
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test('drag preserves the hold at both ends of a move', async () => {
  const { performTargetAuthoredDrag } = setup();
  const destination = { x: 90, y: 440 };
  await performTargetAuthoredDrag({
    ...path,
    plan: {
      ...path.plan,
      durationMs: 1400,
      pointers: [
        {
          pointerId: 0,
          samples: [
            { offsetMs: 0, point },
            { offsetMs: 800, point },
            { offsetMs: 1300, point: destination },
            { offsetMs: 1400, point: destination },
          ],
        },
      ],
    },
  });
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      points: [
        { ...point, ms: 0 },
        { ...point, ms: 800 },
        { ...destination, ms: 1300 },
        { ...destination, ms: 1400 },
      ],
      settledScroll: false,
    }),
  );
});

test('multi-touch preserves simultaneous samples and refuses a missing or displaced finger', async () => {
  const { performMultiTouchGesturePlan: send } = setup();
  const finger = (x: number) => [
    { point: { x, y: 200 }, offsetMs: 0 },
    { point: { x: x + 10, y: 180 }, offsetMs: 300 },
  ];
  const left = { pointerId: 0, samples: finger(100) } as const;
  const right = { pointerId: 1, samples: finger(240) } as const;
  const plan = {
    topology: 'multi',
    intent: 'pan',
    durationMs: 300,
    viewport,
    pointers: [left, right],
  } as const;
  for (const [samples, guard] of [
    [right.samples.slice(1), 'timeline is invalid'],
    [finger(389), 'Every finger must follow'],
    [
      [
        { point, offsetMs: 0 },
        { point, offsetMs: 301 },
      ],
      'Every finger must follow',
    ],
  ] as const) {
    await expect(
      send({ options: path.options, plan: { ...plan, pointers: [left, { ...right, samples }] } }),
    ).rejects.toMatchObject(gestureRefusal(guard));
  }
  expect(sendSimulatorContact).not.toHaveBeenCalled();
  await send({ options: path.options, plan });
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      expectedPid: 13,
      settledScroll: false,
      points: [
        { ms: 0, x: 100, y: 200, additional: [{ x: 240, y: 200 }] },
        { ms: 300, x: 110, y: 180, additional: [{ x: 250, y: 180 }] },
      ],
    }),
  );
});

test('landscape scroll and pan send app coordinates with the verified viewport', async () => {
  const size = { width: 844, height: 390 };
  const b = setup([node], [node], undefined, appBundleId, size);
  await b.scrollDirection({
    direction: 'down',
    target: { appBundleId },
    options: { releaseBehavior: 'controlled' },
  });
  expect(sendSimulatorContact).toHaveBeenLastCalledWith(
    expect.objectContaining({ viewport: size, settledScroll: true }),
  );
  const samples = [
    { point: { x: 700, y: 100 }, offsetMs: 0 },
    { point: { x: 600, y: 200 }, offsetMs: 500 },
  ] as const;
  await b.performGesturePlan({
    ...path,
    plan: {
      ...path.plan,
      viewport: { x: 0, y: 0, ...size },
      pointers: [{ pointerId: 0, samples }],
    },
  });
  expect(sendSimulatorContact).toHaveBeenLastCalledWith(
    expect.objectContaining({
      viewport: expect.objectContaining(size),
      points: [
        { x: 700, y: 100, ms: 0 },
        { x: 600, y: 200, ms: 500 },
      ],
    }),
  );
  expect(b.nativeHitTest).not.toHaveBeenCalled();
});
