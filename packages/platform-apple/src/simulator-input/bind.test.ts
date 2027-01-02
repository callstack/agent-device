import { beforeEach, expect, test, vi } from 'vitest';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { attachSnapshotViewportEvidence } from '@agent-device/contracts/snapshot-private-evidence';
import { ios } from '../snapshot-route.fixtures.ts';
import { bindNativeInput } from './bind.ts';
import { prewarmSimulatorInput, sendSimulatorContact } from './contact.ts';
import type { NativeAxHit } from '../snapshot-source/hit-test.ts';

vi.mock('./contact.ts', () => ({
  SWIPE_TRAVEL_MS: 100,
  MAX_CONTACT_DURATION_MS: 10000,
  prewarmSimulatorInput: vi.fn(async () => {}),
  sendSimulatorEdit: vi.fn(async (contact: import('./contact.ts').SimulatorContact) => {
    await contact.beforeDispatch?.(new AbortController().signal);
    delivered();
  }),
  sendSimulatorContact: vi.fn(async (contact: import('./contact.ts').SimulatorContact) => {
    await contact.beforeDispatch?.(new AbortController().signal);
    delivered();
  }),
}));

const delivered = vi.fn();
const appBundleId = 'dev.example';
const point = { x: 20, y: 120 };
const rect = { x: 0, y: 100, width: 390, height: 50 };
const node: RawSnapshotNode = {
  index: 0,
  pid: 13,
  type: 'Button',
  identifier: 'buy',
  hittable: true,
  rect,
};
const matchedHit = { node, touchMatch: 'element' as const };
const probe = {
  target: { point, node: { type: 'Button', identifier: 'buy', rect } },
  options: { appBundleId },
} as const;
const tap = {
  appBundleId,
  point,
  options: { button: 'primary', count: 1, intervalMs: 0, holdMs: 0, jitterPx: 0, doubleTap: false },
} as const;
const refused = { details: { dispatched: 'no', reason: 'simulator_press_unproven' } };
beforeEach(() => {
  vi.clearAllMocks();
});
function setup(
  changes: Partial<
    Pick<
      SnapshotResult,
      'nodes' | 'foregroundOwnerApp' | 'truncated' | 'comparisonIdentity' | 'keyboard'
    >
  > = {},
  hit: NativeAxHit = matchedHit,
  viewport: typeof rect | null = { x: 0, y: 0, width: 390, height: 844 },
) {
  const snapshot: SnapshotResult = {
    backend: 'xctest',
    producer: 'simulator-ax-bridge',
    nodes: [node],
    truncated: false,
    foregroundOwnerApp: { bundleId: appBundleId },
    comparisonIdentity: {
      producer: 'simulator-ax-bridge',
      intent: 'full',
      lineage: { generation: 'app-1' },
      presentationKey: {
        projection: 'raw',
        depth: null,
        scope: null,
        interactiveOnly: false,
        customActions: false,
      },
      residue: [],
    },
    ...changes,
  };
  if (snapshot.nodes && viewport)
    attachSnapshotViewportEvidence(snapshot.nodes, {
      kind: 'reported',
      rect: viewport,
    });
  const hitTest = vi.fn(async (): Promise<NativeAxHit | null> => hit);
  const captureForegroundOwner = vi.fn(async (): Promise<SnapshotResult> => snapshot);
  const binding = bindNativeInput(
    ios,
    new AbortController().signal,
    { hitTest, captureForegroundOwner },
    new AbortController().signal,
  );
  return { ...binding, hitTest, captureForegroundOwner, snapshot };
}

test('a selector press consumes one matching receiver, then checks again after sender preparation', async () => {
  const b = setup();
  await expect(b.readTouchReceiver(probe)).resolves.toEqual({ kind: 'target' });
  await b.tapPoint(tap);
  expect(delivered).toHaveBeenCalledTimes(1);
  expect(b.captureForegroundOwner).toHaveBeenCalledWith(
    ios,
    { options: { appBundleId, raw: true } },
    expect.any(AbortSignal),
  );
  expect(b.hitTest).toHaveBeenCalledTimes(2);
  expect(b.hitTest).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ pid: 13, generation: 'app-1', point }),
  );
  expect(sendSimulatorContact).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedPid: 13,
      points: [
        { ...point, ms: 0 },
        { ...point, ms: 20 },
      ],
    }),
  );
  await expect(b.tapPoint(tap)).rejects.toMatchObject(refused);
  expect(delivered).toHaveBeenCalledTimes(1);
});

test.each([
  { execution: { surface: 'springboard' } },
  { options: { surface: 'springboard' } },
  { options: { tapOrigin: 'ref-plan' } },
  { options: { button: 'secondary' } },
  { options: { count: 2 } },
  { options: { doubleTap: true } },
  { options: { jitterPx: 1 } },
  { options: { holdMs: 1.5 } },
  { options: { holdMs: -1 } },
  { options: { holdMs: 10_001 } },
] as const)('rejects %j and consumes the verified receiver without sending', async (change) => {
  const b = setup();
  await expect(b.readTouchReceiver(probe)).resolves.toEqual({ kind: 'target' });
  const input =
    'options' in change
      ? { ...tap, options: { ...tap.options, ...change.options } }
      : { ...tap, ...change };
  await expect(b.tapPoint(input)).rejects.toMatchObject(refused);
  await expect(b.tapPoint(tap)).rejects.toMatchObject(refused);
  expect(sendSimulatorContact).not.toHaveBeenCalled();
  expect(b.hitTest).toHaveBeenCalledTimes(1);
});

test('only an explicitly requested coordinate can initiate its own receiver check', async () => {
  const b = setup();
  await expect(b.tapPoint(tap)).rejects.toMatchObject(refused);
  await b.tapPoint({ ...tap, options: { ...tap.options, tapOrigin: 'coordinate' } });
  expect(b.hitTest).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledTimes(1);
});
test.each([
  { truncated: true },
  { nodes: [node, node] },
  {
    nodes: [
      { index: 0, type: 'Application', pid: 13 },
      { ...node, index: 1, pid: 99 },
    ],
  },
  { foregroundOwnerApp: { bundleId: 'other' } },
  { comparisonIdentity: undefined },
])('incomplete or ambiguous proof refuses %j', async (changes) => {
  const b = setup(changes);
  await expect(b.readTouchReceiver(probe)).rejects.toMatchObject(refused);
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});
test.each([
  null,
  { ...matchedHit, touchMatch: undefined },
  { ...matchedHit, node: { ...node, identifier: 'other' } },
  { ...matchedHit, node: { ...node, enabled: false } },
  {
    ...matchedHit,
    landscape: { width: 844, height: 390, x: 120, y: 824, rotation: 'rot90' as const },
  },
])('a changed final hit refuses %j', async (changed) => {
  const b = setup();
  await b.readTouchReceiver(probe);
  b.hitTest.mockResolvedValueOnce(changed);
  await expect(b.tapPoint(tap)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
});

test.each([
  null,
  { x: 1, y: 0, width: 390, height: 844 },
  { x: 0, y: 0, width: 390, height: Infinity },
])('refuses missing, shifted or invalid panel evidence %j', async (viewport) => {
  const b = setup({}, undefined, viewport);
  await expect(b.readTouchReceiver(probe)).rejects.toMatchObject(refused);
  expect(b.hitTest).not.toHaveBeenCalled();
  expect(delivered).not.toHaveBeenCalled();
});

test.each([
  [0, 50],
  [120, 120],
])('a Switch uses the default dwell only without an explicit hold (%i ms)', async (holdMs, ms) => {
  const toggle = { ...node, type: 'Switch' };
  const b = setup({ nodes: [toggle] }, { ...matchedHit, node: toggle });
  await b.readTouchReceiver(probe);
  await b.tapPoint({ ...tap, options: { ...tap.options, holdMs } });
  expect(sendSimulatorContact).toHaveBeenCalledWith(
    expect.objectContaining({
      points: [
        { ...point, ms: 0 },
        { ...point, ms },
      ],
    }),
  );
  expect(delivered).toHaveBeenCalledTimes(1);
});

test('a coordinate press refuses a changed receiver after preparation', async () => {
  const b = setup();
  b.hitTest.mockResolvedValueOnce(matchedHit).mockResolvedValueOnce(null);
  await expect(
    b.tapPoint({ ...tap, options: { ...tap.options, tapOrigin: 'coordinate' } }),
  ).rejects.toMatchObject(refused);
  expect(b.hitTest).toHaveBeenCalledTimes(2);
  expect(delivered).not.toHaveBeenCalled();
});

test('a named AX hit behind an unrelated touch receiver cannot authorize input', async () => {
  const b = setup({}, { ...matchedHit, touchMatch: undefined });
  await expect(b.readTouchReceiver(probe)).rejects.toMatchObject(refused);
  await expect(
    b.tapPoint({ ...tap, options: { ...tap.options, tapOrigin: 'coordinate' } }),
  ).rejects.toMatchObject(refused);
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test('the enclosing SwiftUI Toggle label is not a switch contact point', async () => {
  const owner = { ...node, type: 'Switch', role: 'SwiftUI.AccessibilityNode' };
  const b = setup({ nodes: [owner] }, { ...matchedHit, node: owner });
  await b.readTouchReceiver(probe);
  await expect(b.tapPoint(tap)).rejects.toMatchObject(refused);
  await expect(
    b.tapPoint({ ...tap, options: { ...tap.options, tapOrigin: 'coordinate' } }),
  ).rejects.toMatchObject(refused);
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test.each([100, 101])('the final receiver read has a time limit (%i ms)', async (elapsed) => {
  const b = setup();
  await b.readTouchReceiver(probe);
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    b.hitTest.mockImplementationOnce(async () => {
      now += elapsed;
      return matchedHit;
    });
    if (elapsed === 100) {
      await b.tapPoint(tap);
      expect(delivered).toHaveBeenCalledTimes(1);
    } else {
      await expect(b.tapPoint(tap)).rejects.toMatchObject(refused);
      expect(delivered).not.toHaveBeenCalled();
    }
  } finally {
    clock.mockRestore();
  }
});

test('the verified inner switch receives one press, but a change to the owner refuses', async () => {
  const owner = { ...node, type: 'Switch', role: 'SwiftUI.AccessibilityNode' };
  const hit = { ...matchedHit, node: owner, touchMatch: 'innerSwitch' as const };
  const b = setup({ nodes: [owner] }, hit);
  const inner = { type: 'Switch', rect: { x: 10, y: 110, width: 50, height: 30 } };
  expect(await b.readTouchReceiver({ ...probe, target: { point, node: inner } })).toMatchObject({
    kind: 'other',
    innerSwitchVerified: true,
  });
  await b.tapPoint(tap);
  expect(delivered).toHaveBeenCalledTimes(1);
  await b.readTouchReceiver(probe);
  b.hitTest.mockResolvedValueOnce({ ...hit, touchMatch: 'element' });
  await expect(b.tapPoint(tap)).rejects.toMatchObject(refused);
  expect(delivered).toHaveBeenCalledTimes(1);
});

test.each([
  node,
  { ...node, type: 'Switch', role: 'SwiftUI.AccessibilityNode', identifier: ' ', label: 'Flight' },
])('an inner switch requires an identified Toggle owner (%j)', async (owner) => {
  const b = setup({ nodes: [owner] }, { ...matchedHit, node: owner, touchMatch: 'innerSwitch' });
  await expect(b.readTouchReceiver(probe)).rejects.toMatchObject(refused);
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

const keyboardHidden = { keyboard: { kind: 'absent', treeBound: true } } as const;
const viewport = { x: 0, y: 0, width: 390, height: 844 };
const options = { appBundleId };
const fingers = {
  topology: 'multi',
  intent: 'pan',
  viewport,
  durationMs: 300,
  pointers: [
    {
      pointerId: 0,
      samples: [
        { point, offsetMs: 0 },
        { point: { x: 80, y: 200 }, offsetMs: 300 },
      ],
    },
    {
      pointerId: 1,
      samples: [
        { point: { x: 120, y: 120 }, offsetMs: 0 },
        { point: { x: 180, y: 200 }, offsetMs: 300 },
      ],
    },
  ],
} as const;
const gestureRefused = { details: { dispatched: 'no', reason: 'simulator_gesture_unproven' } };

test('multi-touch dispatches a single synchronized plan after a fresh owner read', async () => {
  const b = setup(keyboardHidden);
  expect(await b.gestureViewport({ options })).toEqual(viewport);
  await b.performGesturePlan({ plan: fingers, options });
  expect(b.captureForegroundOwner).toHaveBeenCalledTimes(2);
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      expectedPid: 13,
      viewport,
      points: [
        { ms: 0, ...point, additional: [{ x: 120, y: 120 }] },
        { ms: 300, x: 80, y: 200, additional: [{ x: 180, y: 200 }] },
      ],
    }),
  );
  expect(delivered).toHaveBeenCalledOnce();
});

test('a named app must own the screen before the sender starts', async () => {
  const b = setup({ ...keyboardHidden, foregroundOwnerApp: { bundleId: 'other' } });
  await expect(b.gestureViewport({ options })).rejects.toMatchObject(gestureRefused);
  await expect(b.performGesturePlan({ options, plan: fingers })).rejects.toMatchObject(
    gestureRefused,
  );
  expect(b.captureForegroundOwner).toHaveBeenCalledTimes(2);
  expect(b.captureForegroundOwner).toHaveBeenCalledWith(
    ios,
    { options: { appBundleId, raw: true } },
    expect.any(AbortSignal),
  );
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test('rejects a changed foreground, process generation, viewport or keyboard after preparing the sender', async () => {
  for (const change of [
    (s: SnapshotResult) => ({ ...s, foregroundOwnerApp: { bundleId: 'other' } }),
    (s: SnapshotResult) => ({
      ...s,
      nodes: attachSnapshotViewportEvidence([{ ...node, pid: 14 }], {
        kind: 'reported',
        rect: viewport,
      }),
    }),
    (s: SnapshotResult) => ({
      ...s,
      comparisonIdentity: { ...s.comparisonIdentity!, lineage: { generation: 'app-2' } },
    }),
    (s: SnapshotResult) => ({ ...s, keyboard: undefined }),
    ...[{ x: 1 }, { y: 1 }].map((offset) => (s: SnapshotResult) => ({
      ...s,
      nodes: attachSnapshotViewportEvidence([node], {
        kind: 'reported',
        rect: { ...viewport, ...offset },
      }),
    })),
    (s: SnapshotResult) => ({
      ...s,
      nodes: attachSnapshotViewportEvidence([node], {
        kind: 'reported',
        rect: { ...viewport, width: 844, height: 390 },
      }),
    }),
  ]) {
    const b = setup(keyboardHidden);
    await b.gestureViewport({ options });
    const first = await b.captureForegroundOwner.mock.results[0]!.value;
    b.captureForegroundOwner.mockResolvedValueOnce(change(first));
    await expect(b.performGesturePlan({ plan: fingers, options })).rejects.toMatchObject(
      gestureRefused,
    );
  }
  expect(delivered).not.toHaveBeenCalled();
});

test('multi-touch refuses system surfaces, unmeasured keyboards and displaced fingers before sender startup', async () => {
  const b = setup(keyboardHidden);
  await expect(b.gestureViewport({ options, scope: 'display' })).rejects.toMatchObject(
    gestureRefused,
  );
  await expect(setup().gestureViewport({ options })).rejects.toMatchObject(gestureRefused);
  const [left, right] = fingers.pointers;
  for (const samples of [
    right.samples.slice(1),
    [right.samples[0], { ...right.samples[1], offsetMs: 299 }],
    [right.samples[0], { ...right.samples[1], point: { x: 390, y: 200 } }],
  ]) {
    await expect(
      b.performGesturePlan({
        options,
        plan: { ...fingers, pointers: [left, { ...right, samples }] },
      }),
    ).rejects.toMatchObject(gestureRefused);
  }
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

const single = {
  topology: 'single',
  intent: 'pan',
  executionProfile: 'timed-pan',
  viewport,
  durationMs: 300,
  pointers: [fingers.pointers[0]],
} as const;

test('landscape sends app coordinates and leaves the panel rotation to the supervisor', async () => {
  const landscape = { x: 0, y: 0, width: 844, height: 390 };
  const b = setup(keyboardHidden, undefined, landscape);
  const end = { x: 700, y: 200 };
  const samples = [single.pointers[0].samples[0], { point: end, offsetMs: 300 }] as const;
  await b.performGesturePlan({
    options,
    plan: { ...single, viewport: landscape, pointers: [{ pointerId: 0, samples }] },
  });
  const [contact] = vi.mocked(sendSimulatorContact).mock.calls[0]!;
  expect(contact.viewport).toEqual(landscape);
  expect(contact.rotation).toBeUndefined();
  expect(contact.points.at(-1)).toEqual({ ...end, ms: 300 });
  expect(delivered).toHaveBeenCalledOnce();
});

test('a timed path preserves the source and destination holds in one contact', async () => {
  const b = setup(keyboardHidden);
  const [start, end] = single.pointers[0].samples;
  const samples = [start, { ...start, offsetMs: 80 }, { ...end, offsetMs: 250 }, end] as const;
  await b.performGesturePlan({
    options,
    plan: { ...single, pointers: [{ pointerId: 0, samples }] },
  });
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      points: samples.map(({ point, offsetMs }) => ({ ...point, ms: offsetMs })),
    }),
  );
  expect(delivered).toHaveBeenCalledOnce();
});

test('swipes include the stock travel time and never start system edge contacts', async () => {
  const b = setup(keyboardHidden);
  for (const contactOrigin of ['screen-edge', 'split-view-divider', 'split-view-edge'] as const) {
    await expect(
      b.performGesturePlan({ options, plan: { ...single, contactOrigin } }),
    ).rejects.toMatchObject(gestureRefused);
  }
  await b.performGesturePlan({ options, plan: { ...single, executionProfile: 'endpoint-hold' } });
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      points: [
        { ...point, ms: 0 },
        { x: 80, y: 200, ms: 400 },
      ],
    }),
  );
  expect(delivered).toHaveBeenCalledOnce();
});

test('launch preparation has no target and failed preparation does not authorize a tap', async () => {
  const request = new AbortController().signal;
  const lifetime = new AbortController().signal;
  const prepareNativeReader = vi.fn(async () => {
    throw new Error('not ready');
  });
  const captureForegroundOwner = vi.fn();
  const b = bindNativeInput(
    ios,
    request,
    { prepareNativeReader, captureForegroundOwner },
    lifetime,
  );
  const ready = { ...ios, simulatorSetPath: '/tmp/isolated-simulators' };
  vi.mocked(prewarmSimulatorInput).mockRejectedValueOnce(new Error('not ready'));
  b.prewarmInput(ready);
  expect(prepareNativeReader).toHaveBeenCalledWith(ready, lifetime);
  expect(prewarmSimulatorInput).toHaveBeenCalledWith(
    { udid: ready.id, simulatorSetPath: ready.simulatorSetPath },
    lifetime,
  );
  expect(captureForegroundOwner).not.toHaveBeenCalled();
  await expect(b.tapPoint(tap)).rejects.toMatchObject({
    details: { reason: 'simulator_press_unproven', dispatched: 'no' },
  });
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test('edits recheck the field at its center after the sender is ready', async () => {
  const field = { ...node, type: 'TextField', focused: true };
  const b = setup({ nodes: [field] }, { ...matchedHit, node: { ...field, pid: undefined } });
  const edit = () => b.text.typeText({ options: { appBundleId }, text: 'abc', delayMs: 0 });
  await edit();
  expect(b.hitTest).toHaveBeenCalledWith(
    expect.objectContaining({ pid: 13, generation: 'app-1', point: { x: 195, y: 125 } }),
  );
  b.hitTest.mockResolvedValueOnce(matchedHit);
  await expect(edit()).rejects.toMatchObject(refused);
  expect(delivered).toHaveBeenCalledOnce();
});

test('Back requires an app session before reading the navigation bar', async () => {
  const b = setup();
  for (const input of [
    {},
    { options: { appBundleId: 'com.apple.springboard' } },
    { options: { appBundleId }, execution: { surface: 'springboard' as const } },
  ]) {
    await expect(b.system.back(input)).rejects.toMatchObject(refused);
  }
  expect(b.captureForegroundOwner).not.toHaveBeenCalled();
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test('Back checks the bar button twice before sending exactly one contact', async () => {
  const bar = { ...node, type: 'NavigationBar', identifier: 'Details' };
  const back = {
    ...node,
    index: 1,
    parentIndex: 0,
    identifier: 'BackButton',
    role: 'UIAccessibilityBackButtonElement',
    label: 'Inbox',
  };
  const b = setup({ nodes: [bar, back] }, { node: back, touchMatch: 'element' });
  const root = setup({ nodes: [{ ...bar, identifier: 'Inbox' }] });
  b.captureForegroundOwner.mockResolvedValueOnce(b.snapshot).mockResolvedValue(root.snapshot);
  await b.system.back({ options: { appBundleId } });
  expect(b.hitTest).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledOnce();
  expect(sendSimulatorContact).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedPid: 13,
      points: [
        { x: 195, y: 125, ms: 0 },
        { x: 195, y: 125, ms: 20 },
      ],
    }),
  );
});
