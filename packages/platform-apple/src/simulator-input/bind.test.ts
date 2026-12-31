import {
  landscape,
  panelHold,
  delivered,
  appBundleId,
  point,
  rect,
  node,
  hit,
  probe,
  tap,
  setup,
  refused,
} from './bind.fixtures.ts';
import { attachSnapshotCompleteTree } from '@agent-device/contracts/snapshot-private-evidence';
import { expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { ios } from '../snapshot-route.fixtures.ts';
import { bindNativeSimulatorInput } from './bind.ts';
import {
  prewarmSimulatorInput,
  sendSimulatorContact,
  sendSimulatorFieldKey,
  sendSimulatorText,
} from './contact.ts';

const coordinateTap = { ...tap, options: { ...tap.options, coordinateTarget: true as const } };
const tappable = { ...node, hittable: true };

test('an explicit coordinate tap checks the app receiver twice and consumes any previous proof', async () => {
  const b = setup([tappable]);
  await b.querySelector(probe);
  b.nativeHitTest.mockClear();
  b.captureForegroundOwner.mockClear();
  await b.tapPoint(coordinateTap);
  expect(b.captureForegroundOwner).toHaveBeenCalledTimes(1);
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledTimes(1);
  await expect(b.tapPoint(tap)).rejects.toMatchObject(refused);
});

test('coordinates refuse ambiguous, unavailable, foreign or changed receivers before contact', async () => {
  for (const nodes of [
    [tappable, { ...tappable, index: 1 }],
    [node],
    [{ ...tappable, enabled: false }],
    [{ ...tappable, hittable: false }],
  ]) {
    await expect(setup(nodes).tapPoint(coordinateTap)).rejects.toMatchObject(refused);
    expect(delivered).not.toHaveBeenCalled();
  }
  const b = setup([tappable]);
  b.nativeHitTest.mockResolvedValueOnce({ ...hit, pid: 99 });
  await expect(b.tapPoint(coordinateTap)).rejects.toMatchObject(refused);
  b.nativeHitTest
    .mockResolvedValueOnce(hit)
    .mockResolvedValueOnce({ ...hit, node: { ...node, label: 'Cover' } });
  await expect(b.tapPoint(coordinateTap)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});

test('coordinates never dispatch on SpringBoard, outside the app or with a hold', async () => {
  const b = setup([tappable]);
  await expect(
    b.tapPoint({ ...coordinateTap, execution: { surface: 'springboard' } }),
  ).rejects.toMatchObject(refused);
  await expect(b.tapPoint({ ...coordinateTap, point: { x: 390, y: 120 } })).rejects.toMatchObject(
    refused,
  );
  await expect(
    b.tapPoint({ ...coordinateTap, options: { ...coordinateTap.options, holdMs: 200 } }),
  ).rejects.toMatchObject(refused);
  expect(b.nativeHitTest).not.toHaveBeenCalled();
  expect(delivered).not.toHaveBeenCalled();
});

test('a live probe authorizes only one matching tap', async () => {
  const { querySelector, tapPoint, nativeHitTest } = setup();
  await expect(tapPoint(tap)).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'simulator_press_unproven', dispatched: 'no' },
    message: expect.stringContaining('Use a selector or a fresh ref from snapshot -i'),
  });
  expect(nativeHitTest).not.toHaveBeenCalled();
  expect(sendSimulatorContact).not.toHaveBeenCalled();
  await querySelector(probe);
  await tapPoint(tap);
  await expect(tapPoint(tap)).rejects.toMatchObject(refused);
  expect(nativeHitTest).toHaveBeenCalledTimes(2);
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      expectedPid: 13,
      settledScroll: false,
      points: [
        { ...point, ms: 0 },
        { ...point, ms: 20 },
      ],
    }),
  );
});
test('a receiver in another process at dispatch prevents contact', async () => {
  const { querySelector, tapPoint, nativeHitTest } = setup();
  await querySelector(probe);
  nativeHitTest.mockResolvedValueOnce({ ...hit, pid: 20 });
  await expect(tapPoint(tap)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});
test('ambiguous hits cannot authorize taps', async () => {
  const { querySelector, tapPoint } = setup([node, { ...node, index: 1 }]);
  await expect(querySelector(probe)).rejects.toMatchObject(refused);
  await expect(tapPoint(tap)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});

test('a UIKit cell proxy needs the same identifier, label and frame as its concrete hit', async () => {
  const cell = {
    ...node,
    type: 'Cell',
    role: 'UITableViewCellAccessibilityElement',
    label: 'Row 24',
  };
  const { querySelector, tapPoint, nativeHitTest } = setup([cell]);
  const receiver = { ...node, role: 'UITableViewCell', label: cell.label };
  for (const change of [
    { identifier: 'other' },
    { label: 'Other' },
    { rect: { ...rect, y: 101 } },
    { role: 'UIView' },
  ]) {
    nativeHitTest.mockResolvedValueOnce({ pid: 13, node: { ...receiver, ...change } });
    await expect(querySelector(probe)).rejects.toMatchObject(refused);
  }
  nativeHitTest.mockResolvedValue({ pid: 13, node: receiver });
  await querySelector(probe);
  await tapPoint(tap);
  expect(sendSimulatorContact).toHaveBeenCalledTimes(1);
});

test('typing requires a named foreground app and invalidates outstanding tap proof', async () => {
  const { querySelector, tapPoint, typeText } = setup();
  const input = { text: 'Café', delayMs: 0, options: { appBundleId } };
  await expect(typeText({ ...input, options: {} })).rejects.toMatchObject(refused);
  await expect(typeText({ ...input, delayMs: -1 })).rejects.toMatchObject(refused);
  await expect(typeText({ ...input, options: { appBundleId: 'dev.other' } })).rejects.toMatchObject(
    refused,
  );
  expect(sendSimulatorText).not.toHaveBeenCalled();
  await querySelector(probe);
  await typeText(input);
  await expect(tapPoint(tap)).rejects.toMatchObject(refused);
  expect(sendSimulatorText).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
    input.text,
    { timing: undefined },
  );
});

test('scrolling discards any outstanding receiver proof', async () => {
  const { querySelector, scrollDirection, tapPoint } = setup();
  await querySelector(probe);
  await scrollDirection({
    direction: 'down',
    target: { appBundleId },
    options: { releaseBehavior: 'controlled' },
  });
  await expect(tapPoint(tap)).rejects.toMatchObject(refused);
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13, settledScroll: true }),
  );
});

const fill = {
  point,
  appBundleId,
  text: 'new',
  delayMs: 0,
  allowNonHittableCoordinateFallback: false,
  target: { identifier: 'field', type: 'TextField' },
};
const field = { ...node, identifier: 'field', type: 'TextField' };
test('fill taps only an unfocused matching field and sends its identity', async () => {
  for (const focused of [true, false]) {
    const { fillPoint, nativeHitTest } = setup([{ ...field, focused }]);
    nativeHitTest.mockResolvedValue({ ...hit, node: field });
    vi.mocked(sendSimulatorText).mockClear();
    await fillPoint(fill);
    expect(sendSimulatorContact).toHaveBeenCalledTimes(focused ? 0 : 1);
    expect(sendSimulatorText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ expectedPid: 13 }),
      'new',
      { fill: { identifier: 'field', secure: false } },
    );
  }
});
test('a mismatched, anonymous or ambiguous field cannot receive input', async () => {
  for (const nodes of [[node], [field, { ...field, index: 1, rect: { ...rect, y: 200 } }]]) {
    const { fillPoint, nativeHitTest } = setup(nodes);
    nativeHitTest.mockResolvedValue({ ...hit, node: nodes[0]! });
    vi.mocked(sendSimulatorText).mockClear();
    await expect(fillPoint(fill)).rejects.toMatchObject(refused);
    await expect(fillPoint({ ...fill, target: undefined })).rejects.toMatchObject(refused);
    expect(sendSimulatorText).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
  }
});
test('secure fill refuses unsupported characters before focus and carries the secure trait on clear', async () => {
  const secure = { ...field, type: 'SecureTextField', password: true };
  const { fillPoint, nativeHitTest } = setup([secure]);
  nativeHitTest.mockResolvedValue({ ...hit, node: secure });
  const command = { ...fill, target: { ...fill.target, type: secure.type } };
  vi.mocked(sendSimulatorText).mockClear();
  await expect(fillPoint({ ...command, text: '👋' })).rejects.toMatchObject(refused);
  expect(nativeHitTest).not.toHaveBeenCalled();
  await fillPoint({ ...command, text: '' });
  expect(sendSimulatorText).toHaveBeenCalledExactlyOnceWith(expect.anything(), '', {
    fill: { identifier: 'field', secure: true },
  });
});

test('a refusal after focus cannot claim that no input was dispatched', async () => {
  const { fillPoint, nativeHitTest } = setup([field]);
  nativeHitTest.mockResolvedValue({ ...hit, node: field });
  vi.mocked(sendSimulatorText)
    .mockClear()
    .mockRejectedValueOnce(new AppError('COMMAND_FAILED', 'focus changed', { dispatched: 'no' }));
  await expect(fillPoint(fill)).rejects.toMatchObject({
    details: { dispatched: 'unknown', dispatchedSteps: 1 },
  });
  expect(sendSimulatorContact).toHaveBeenCalledTimes(1);
  expect(sendSimulatorText).toHaveBeenCalledTimes(1);
});

test('a long press checks the resolved identifier and holds the same point', async () => {
  for (const durationMs of [undefined, 650]) {
    const { longPressPoint, tapPoint } = setup();
    await expect(longPressPoint({ point, appBundleId })).rejects.toMatchObject(refused);
    await expect(
      longPressPoint({ point, appBundleId, targetIdentifier: 'other' }),
    ).rejects.toMatchObject(refused);
    await longPressPoint({ point, appBundleId, targetIdentifier: 'row', durationMs });
    expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        points: [
          { ...point, ms: 0 },
          { ...point, ms: durationMs ?? 800 },
        ],
        settledScroll: false,
      }),
    );
    await expect(tapPoint(tap)).rejects.toMatchObject(refused);
  }
});
test('a changed receiver prevents holding a different app control', async () => {
  const { longPressPoint, nativeHitTest } = setup();
  nativeHitTest
    .mockResolvedValueOnce(hit)
    .mockResolvedValueOnce({ ...hit, node: { ...node, identifier: 'other' } });
  await expect(
    longPressPoint({ point, appBundleId, targetIdentifier: 'row' }),
  ).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});

test('Return needs a single identified, focused app field and makes no visibility claim', async () => {
  const field = { ...node, type: 'SecureTextField', focused: true };
  const input = { options: { appBundleId } };
  const { keyboardEnter, keyboardStatus } = setup([field]);
  expect(await keyboardStatus(input)).toEqual({ kind: 'keyboard', visible: false });
  expect(await keyboardEnter(input)).toEqual({ kind: 'visibility-echo' });
  expect(sendSimulatorFieldKey).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
    { identifier: 'row', secure: true },
    'return',
  );
  for (const nodes of [[node], [field, { ...node, index: 1 }]])
    await expect(setup(nodes).keyboardEnter(input)).rejects.toMatchObject(refused);
  expect(sendSimulatorFieldKey).toHaveBeenCalledTimes(1);
});

test('one proven capture serves one probe and still requires two live hits', async () => {
  const nodes = [node];
  const binding = setup(nodes, [node]);
  await binding.pressCapture(
    { options: { appBundleId } },
    appBundleId,
    new AbortController().signal,
  );
  await binding.querySelector(probe);
  await binding.tapPoint(tap);
  expect(binding.captureForegroundOwner).toHaveBeenCalledTimes(1);
  expect(binding.nativeHitTest).toHaveBeenCalledTimes(2);
  await binding.querySelector(probe);
  expect(binding.captureForegroundOwner).toHaveBeenCalledTimes(2);
});
test('a duplicate hidden by projection prevents dispatch', async () => {
  const nodes = [node];
  const binding = setup(nodes, [node, { ...node, index: 1 }]);
  await binding.pressCapture(
    { options: { appBundleId } },
    appBundleId,
    new AbortController().signal,
  );
  await expect(binding.querySelector(probe)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});
test('an incomplete selector capture cannot replace the owner capture', async () => {
  const binding = setup();
  await binding.pressCapture(
    { options: { appBundleId } },
    appBundleId,
    new AbortController().signal,
  );
  await binding.querySelector(probe);
  expect(binding.captureForegroundOwner).toHaveBeenCalledTimes(2);
});

test('an old selector capture must refresh before the live probe', async () => {
  const binding = setup([node], [node]);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  try {
    await binding.pressCapture(
      { options: { appBundleId } },
      appBundleId,
      new AbortController().signal,
    );
    clock.mockReturnValue(101);
    await binding.querySelector(probe);
    expect(binding.captureForegroundOwner).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

test('a selector capture cannot authorize a tap or cross app boundaries', async () => {
  const binding = setup([node], [node]);
  const capture = () =>
    binding.pressCapture({ options: { appBundleId } }, appBundleId, new AbortController().signal);
  await capture();
  await expect(binding.tapPoint(tap)).rejects.toMatchObject(refused);
  await capture();
  await expect(
    binding.querySelector({ ...probe, options: { appBundleId: 'dev.other' } }),
  ).rejects.toMatchObject(refused);
  expect(binding.captureForegroundOwner).toHaveBeenCalledTimes(3);
  expect(delivered).not.toHaveBeenCalled();
});

test('dismiss observes the keyboard once and never submits or taps', async () => {
  const input = { options: { appBundleId } };
  vi.mocked(sendSimulatorFieldKey).mockClear();
  vi.mocked(sendSimulatorText).mockClear();
  const hidden = setup();
  await expect(hidden.keyboardDismiss(input)).resolves.toEqual({
    kind: 'mechanism',
    wasVisible: false,
    visible: false,
    dismissed: false,
  });
  expect(sendSimulatorContact).not.toHaveBeenCalled();
  expect(hidden.captureForegroundOwner).toHaveBeenCalledOnce();
  const shown = setup([node], undefined, {
    kind: 'derived',
    treeBound: true,
    derivation: 'docked-tree',
    frame: { x: 0, y: 500, width: 390, height: 344 },
  });
  await expect(shown.keyboardDismiss(input)).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: { reason: 'keyboard_dismiss_unavailable', dispatched: 'no' },
  });
  expect(sendSimulatorContact).not.toHaveBeenCalled();
  expect(shown.captureForegroundOwner).toHaveBeenCalledOnce();
  const unknown = setup([node], undefined, { kind: 'visibility-only', visible: false });
  await expect(unknown.keyboardDismiss(input)).rejects.toMatchObject({
    code: 'OBSERVATION_UNAVAILABLE',
    details: { dispatched: 'no' },
  });
  expect(sendSimulatorFieldKey).not.toHaveBeenCalled();
  expect(sendSimulatorText).not.toHaveBeenCalled();
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test('press starts the sender before reading the tree, without blocking capture', async () => {
  const warm = Promise.withResolvers<void>();
  vi.mocked(prewarmSimulatorInput).mockReturnValueOnce(warm.promise);
  const runtime = new AbortController();
  const route = setup();
  const binding = bindNativeSimulatorInput(
    ios,
    new AbortController().signal,
    route,
    runtime.signal,
  );
  try {
    await binding.pressCapture(
      { options: { appBundleId } },
      appBundleId,
      new AbortController().signal,
    );
    expect(prewarmSimulatorInput).toHaveBeenCalledBefore(route.captureForegroundOwner);
    expect(sendSimulatorContact).not.toHaveBeenCalled();
  } finally {
    warm.resolve();
    runtime.abort();
  }
});

test('one verified press honors explicit holds without replaying the probe', async () => {
  for (const holdMs of [1, 120, 800, 10000]) {
    const { querySelector, tapPoint, nativeHitTest } = setup();
    await querySelector(probe);
    const held = { ...tap, options: { ...tap.options, holdMs } };
    await tapPoint(held);
    await expect(tapPoint(held)).rejects.toMatchObject(refused);
    expect(nativeHitTest).toHaveBeenCalledTimes(2);
    expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        points: [
          { ...point, ms: 0 },
          { ...point, ms: holdMs },
        ],
      }),
    );
  }
});

test('a hold refuses changed receivers, invalid timing and repeated contacts', async () => {
  for (const change of [
    { holdMs: -1 },
    { holdMs: 1.5 },
    { holdMs: 10001 },
    { count: 2 },
    { doubleTap: true },
  ]) {
    const { querySelector, tapPoint } = setup();
    await querySelector(probe);
    await expect(
      tapPoint({ ...tap, options: { ...tap.options, holdMs: 800, ...change } }),
    ).rejects.toMatchObject(refused);
    expect(sendSimulatorContact).not.toHaveBeenCalled();
  }
  const { querySelector, tapPoint, nativeHitTest } = setup();
  await querySelector(probe);
  nativeHitTest.mockResolvedValueOnce({ ...hit, node: { ...node, identifier: 'other' } });
  await expect(
    tapPoint({ ...tap, options: { ...tap.options, holdMs: 800 } }),
  ).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});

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
  await expect(gestureViewport({ ...path, scope: 'display' })).rejects.toMatchObject(refused);
  await expect(send({ plan })).rejects.toMatchObject(refused);
  await expect(send({ ...path, options: { appBundleId: 'dev.other' } })).rejects.toMatchObject(
    refused,
  );
  for (const change of [
    { contactOrigin: 'screen-edge' },
    { contactOrigin: 'split-view-divider' },
    { durationMs: 501 },
    { viewport: { ...viewport, width: 380 } },
  ] as const)
    await expect(send({ ...path, plan: { ...plan, ...change } })).rejects.toMatchObject(refused);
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
});
test('an unproven keyboard state prevents contact even with a supplied viewport', async () => {
  const { performGesturePlan } = setup([node], undefined, { kind: 'absent' });
  await expect(performGesturePlan(path)).rejects.toMatchObject(refused);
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
  for (const samples of [
    right.samples.slice(1),
    finger(389),
    [
      { point, offsetMs: 0 },
      { point, offsetMs: 301 },
    ],
  ]) {
    await expect(
      send({ options: path.options, plan: { ...plan, pointers: [left, { ...right, samples }] } }),
    ).rejects.toMatchObject(refused);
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

const webButton = {
  hittable: true,
  ...node,
  index: 1,
  identifier: undefined,
  label: 'Web choice',
  pid: 42,
  role: 'WebAccessibilityObjectWrapper',
};
async function webProbe(nodes: RawSnapshotNode[] = [node, webButton]) {
  const binding = setup(nodes, nodes);
  binding.nativeHitTest.mockResolvedValue({ pid: 42, node: webButton });
  await binding.pressCapture(
    { options: { appBundleId } },
    appBundleId,
    new AbortController().signal,
  );
  return binding;
}
test('a button in the current WebContent tree needs two web hits and one app contact', async () => {
  const b = await webProbe();
  await b.querySelector(probe);
  await b.tapPoint(tap);
  expect(delivered).toHaveBeenCalledOnce();
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
  );
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(b.nativeHitTest).toHaveBeenLastCalledWith(ios, 13, point, expect.any(AbortSignal));
});
test('a foreign hit cannot stand in for a different page or an ambiguous button', async () => {
  for (const nodes of [
    [node],
    [node, { ...webButton, pid: 91 }],
    [node, { ...webButton, hittable: false }],
    [node, webButton, { ...webButton, index: 2, pid: 91 }],
  ]) {
    const b = await webProbe(nodes);
    await expect(b.querySelector(probe)).rejects.toMatchObject(refused);
    expect(delivered).not.toHaveBeenCalled();
  }
});
test('a web receiver proof cannot survive a page restart, an app cover or an explicit hold', async () => {
  for (const pid of [43, 13, 42]) {
    const b = await webProbe();
    await b.querySelector(probe);
    b.nativeHitTest.mockResolvedValue({ pid, node: webButton });
    await expect(
      b.tapPoint({ ...tap, options: { ...tap.options, holdMs: pid === 42 ? 300 : 0 } }),
    ).rejects.toMatchObject(refused);
    expect(delivered).not.toHaveBeenCalled();
  }
});
test('a web button cannot be tapped from a probe without the selector capture', async () => {
  const b = setup([node, webButton]);
  b.nativeHitTest.mockResolvedValue({ pid: 42, node: webButton });
  await expect(b.querySelector(probe)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});

test('mutating a shared coordinate object cannot move a verified press', async () => {
  const b = setup();
  const shared = { ...point };
  await b.querySelector({ ...probe, point: shared });
  shared.x += 10;
  await expect(b.tapPoint({ ...tap, point: shared })).rejects.toMatchObject(refused);
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test('web links require a direct link hit, including at dispatch', async () => {
  const link = { ...webButton, type: 'Link', label: 'Details' };
  for (const role of ['Link', 'StaticText']) {
    const b = await webProbe([node, link]);
    b.nativeHitTest.mockResolvedValue({ pid: 42, node: link });
    await b.querySelector(probe);
    b.nativeHitTest.mockResolvedValue({ pid: 42, node: { ...link, type: role } });
    if (role === 'Link') {
      await b.tapPoint(tap);
      expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ expectedPid: 13 }),
      );
      expect(delivered).toHaveBeenCalledOnce();
    } else {
      await expect(b.tapPoint(tap)).rejects.toMatchObject(refused);
      expect(delivered).not.toHaveBeenCalled();
    }
  }
});

test('only a sole identical WebKit link child can repeat its parent', async () => {
  const link = { ...webButton, type: 'Link', label: 'Details' };
  const child = { ...link, index: 2, parentIndex: 1 };
  for (const extra of [
    [child],
    [{ ...child, parentIndex: 0 }],
    [{ ...child, pid: 91 }],
    [{ ...child, visibleToUser: false }],
    [child, { ...node, index: 3, parentIndex: 1 }],
    [child, { ...node, index: 3, parentIndex: 2 }],
  ]) {
    const b = await webProbe([node, link, ...extra]);
    b.nativeHitTest.mockResolvedValue({ pid: 42, node: link });
    if (extra.length === 1 && extra[0] === child) {
      await b.querySelector(probe);
      await b.tapPoint(tap);
      expect(delivered).toHaveBeenCalledOnce();
    } else {
      await expect(b.querySelector(probe)).rejects.toMatchObject(refused);
      expect(delivered).not.toHaveBeenCalled();
    }
  }
});

const webInput = { ...webButton, type: 'TextField', label: 'Name' };
const webIdentity = {
  webPid: 42,
  label: 'Name',
  point: { x: 195, y: 125, width: 390, height: 844 },
  secure: false,
};
test('web fill binds the selector, both hits and editing focus to one page under the app', async () => {
  const nodes = [node, webInput];
  const b = setup(nodes, nodes);
  b.nativeHitTest.mockResolvedValue({ pid: 42, node: webInput });
  vi.mocked(sendSimulatorText).mockClear();
  await b.fillPoint({ ...fill, target: webInput });
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
  );
  expect(sendSimulatorText).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
    fill.text,
    { fill: webIdentity },
  );
});
test('web fill refuses changed page, label, frame, cover or password before contact', async () => {
  for (const changed of [
    { pid: 43 },
    { label: 'Other' },
    { rect: { ...rect, y: 110 } },
    { type: 'SecureTextField' },
    { hittable: false },
  ]) {
    const input = { ...webInput, ...changed };
    const nodes = [node, input];
    const b = setup(nodes, nodes);
    b.nativeHitTest.mockResolvedValue({ pid: input.pid, node: input });
    vi.mocked(sendSimulatorText).mockClear();
    await expect(b.fillPoint({ ...fill, target: webInput })).rejects.toMatchObject(refused);
    expect(sendSimulatorText).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
  }
});
test('web typing pins the unique focused plain field and never replaces its value', async () => {
  const focused = { ...webInput, focused: true };
  const command = { text: 'abc', delayMs: 0, options: { appBundleId } };
  vi.mocked(sendSimulatorText).mockClear();
  await setup([node, focused]).typeText(command);
  expect(sendSimulatorText).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
    command.text,
    { focus: webIdentity },
  );
  for (const nodes of [
    [node, focused, { ...focused, index: 2 }],
    [node, { ...focused, type: 'SecureTextField' }],
    [node, { ...focused, pid: 13 }],
  ]) {
    await expect(setup(nodes).typeText(command)).rejects.toMatchObject(refused);
  }
  expect(sendSimulatorText).toHaveBeenCalledTimes(1);
});
test('web password replacement preserves secure mode and rejects non-ASCII before focusing', async () => {
  const secure = { ...webInput, type: 'SecureTextField' };
  const nodes = [node, secure];
  const b = setup(nodes, nodes);
  b.nativeHitTest.mockResolvedValue({ pid: 42, node: secure });
  vi.mocked(sendSimulatorText).mockClear();
  await expect(b.fillPoint({ ...fill, text: 'é', target: secure })).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
  await b.fillPoint({ ...fill, target: secure });
  expect(sendSimulatorText).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
    fill.text,
    { fill: { ...webIdentity, secure: true } },
  );
});

test('a populated WebKit text view uses its own text hit and rechecks multiline focus', async () => {
  const editor = { ...webInput, type: 'TextView' };
  const glyph = {
    ...webInput,
    index: 2,
    parentIndex: 1,
    type: 'StaticText',
    rect: { x: 10, y: 110, width: 50, height: 20 },
  };
  const nodes = [node, editor, glyph];
  const b = setup(nodes, nodes);
  b.nativeHitTest.mockResolvedValue({ pid: 42, node: editor });
  vi.mocked(sendSimulatorText).mockClear();
  const text = 'First\nSecond';
  await expect(b.fillPoint({ ...fill, target: editor, text, delayMs: 10 })).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    ...refused,
  });
  expect(delivered).not.toHaveBeenCalled();
  expect(sendSimulatorText).not.toHaveBeenCalled();
  b.nativeHitTest.mockClear();
  await b.fillPoint({ ...fill, target: editor, text });
  const at = { x: 35, y: 120 };
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  for (const call of b.nativeHitTest.mock.calls) expect(call.at(2)).toEqual(at);
  expect(sendSimulatorText).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
    text,
    { fill: { ...webIdentity, point: { ...at, width: 390, height: 844 }, multiline: true } },
  );
});

test('identified native text views carry multiline proof on both fill and type', async () => {
  const notes = { ...field, type: 'TextView', role: 'UITextView', focused: true };
  const b = setup([notes], [notes]);
  b.nativeHitTest.mockResolvedValue({ ...hit, node: notes });
  vi.mocked(sendSimulatorText).mockClear();
  const text = 'First\nSecond';
  await b.fillPoint({ ...fill, text, target: notes });
  expect(b.nativeHitTest).not.toHaveBeenCalled();
  await b.typeText({ text, delayMs: 0, options: { appBundleId } });
  const identity = { identifier: 'field', secure: false, multiline: true };
  expect(sendSimulatorText).toHaveBeenNthCalledWith(1, expect.anything(), text, { fill: identity });
  expect(sendSimulatorText).toHaveBeenNthCalledWith(2, expect.anything(), text, {
    focus: identity,
  });
  expect(delivered).not.toHaveBeenCalled();
});

test('focused text views reject ambiguous identity, changed geometry and wrong processes', async () => {
  const notes = { ...field, type: 'TextView', role: 'UITextView', focused: true };
  for (const tree of [
    [notes, { ...notes, index: 2 }],
    [node, { ...notes, pid: 99 }],
    [{ ...notes, rect: { ...rect, x: 120 } }],
    [{ ...notes, focused: false }],
  ]) {
    const b = setup(tree, tree);
    vi.mocked(sendSimulatorText).mockClear();
    await expect(b.fillPoint({ ...fill, target: notes })).rejects.toMatchObject(refused);
    expect(sendSimulatorText).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
  }
});

test('named keys require a verified field and cannot fall back to Return', async () => {
  vi.mocked(sendSimulatorFieldKey).mockClear();
  const field = { ...node, type: 'TextField', focused: true };
  const input = { options: { appBundleId }, key: 'left', modifiers: [] };
  const binding = setup([field]);
  for (const bad of [
    { ...input, key: 'x' },
    { ...input, modifiers: ['command'] as const },
  ]) {
    await expect(binding.keyboardPress(bad)).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
      details: { dispatched: 'no' },
    });
  }
  await expect(setup([node]).keyboardPress(input)).rejects.toMatchObject(refused);
  await binding.keyboardPress(input);
  expect(sendSimulatorFieldKey).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
    { identifier: 'row', secure: false },
    'left',
  );
});

test('focus checks the same app field after one tap and never writes text', async () => {
  const b = setup([field], [field]);
  const input = { point, options: { appBundleId } };
  b.nativeHitTest.mockResolvedValue({ pid: 13, node: field });
  vi.mocked(sendSimulatorText).mockClear();
  const after = { ...field, focused: true };
  const before = await b.captureForegroundOwner();
  b.captureForegroundOwner
    .mockResolvedValueOnce(before)
    .mockResolvedValueOnce(attachSnapshotCompleteTree({ ...before, nodes: [after] }, [after]));
  await b.focusPoint(input);
  expect(delivered).toHaveBeenCalledTimes(1);
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(sendSimulatorText).not.toHaveBeenCalled();
  await expect(b.focusPoint(input)).rejects.toMatchObject({
    details: { dispatched: 'unknown', dispatchedSteps: 1 },
  });
  expect(delivered).toHaveBeenCalledTimes(2);
});

test('focus refuses buttons, duplicate field identifiers and a changed receiver before dispatch', async () => {
  const input = { point, options: { appBundleId } };
  await expect(setup([node], [node]).focusPoint(input)).rejects.toMatchObject(refused);
  const duplicate = setup([field], [field, { ...field, index: 1, rect: { ...rect, y: 200 } }]);
  duplicate.nativeHitTest.mockResolvedValue({ pid: 13, node: field });
  await expect(duplicate.focusPoint(input)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
  const b = setup([field], [field]);
  b.nativeHitTest.mockResolvedValueOnce({ pid: 13, node: field });
  await expect(b.focusPoint(input)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});

test('landscape fill maps the focus tap and Return verifies the secure field', async () => {
  const secure = { ...field, type: 'SecureTextField' };
  const b = setup([secure], [secure], undefined, appBundleId, landscape);
  b.nativeHitTest.mockResolvedValue({ ...hit, node: secure, landscape });
  await b.fillPoint({ ...fill, target: { ...fill.target, type: secure.type } });
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(panelHold(50));
  const focused = { ...secure, focused: true };
  const keys = setup([focused], [focused], undefined, appBundleId, landscape);
  await keys.keyboardEnter({ options: { appBundleId } });
  expect(sendSimulatorFieldKey).toHaveBeenCalledWith(
    expect.objectContaining({ expectedPid: 13 }),
    { identifier: 'field', secure: true },
    'return',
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

test('a delayed fill checks the full budget before a focus tap', async () => {
  const b = setup([field]);
  b.nativeHitTest.mockResolvedValue({ ...hit, node: field });
  vi.mocked(sendSimulatorText).mockClear();
  await expect(b.fillPoint({ ...fill, delayMs: 10000 })).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
  expect(sendSimulatorText).not.toHaveBeenCalled();
  await b.fillPoint({ ...fill, delayMs: 75 });
  expect(delivered).toHaveBeenCalledOnce();
  expect(sendSimulatorText).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    fill.text,
    expect.objectContaining({ timing: expect.objectContaining({ delayMs: 75 }) }),
  );
});
