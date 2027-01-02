import { beforeEach, expect, test, vi } from 'vitest';
import {
  DEFAULT_IOS_SCROLL_DURATION_MS,
  DEFAULT_REFRESH_PULL_AMOUNT,
  DEFAULT_REFRESH_PULL_DURATION_MS,
} from '@agent-device/contracts/scroll-command';
import type { ScrollDirectionInput } from '@agent-device/contracts/scroll-runtime';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { attachSnapshotViewportEvidence } from '@agent-device/contracts/snapshot-private-evidence';
import { simulatorAddressFor } from './core/simctl.ts';
import { ios } from './snapshot-route.fixtures.ts';
import { sendSimulatorContact, type SimulatorContact } from './simulator-input/contact.ts';
import { scrollOnSimulator } from './simulator-scroll.ts';

vi.mock('./simulator-input/contact.ts', () => ({
  sendSimulatorContact: vi.fn(async (contact: SimulatorContact) => {
    if (!contact.signal) throw new Error('missing contact signal');
    await contact.beforeDispatch?.(contact.signal);
    delivered(contact);
  }),
}));
const delivered = vi.fn<(contact: SimulatorContact) => void>();
beforeEach(() => vi.clearAllMocks());

const appBundleId = 'org.example';
const screen = { x: 0, y: 0, width: 390, height: 844 };
const keyboard = {
  kind: 'derived',
  derivation: 'docked-tree',
  treeBound: true,
  frame: { x: 0, y: 553, width: 390, height: 291 },
} as const;
const refused = { details: { dispatched: 'no', reason: 'simulator_scroll_unproven' } };

type CaptureChanges = Partial<
  Pick<SnapshotResult, 'foregroundOwnerApp' | 'keyboard' | 'nodes' | 'truncated'>
>;
function snapshot(changes: CaptureChanges = {}, rect = screen): SnapshotResult {
  const result: SnapshotResult = {
    backend: 'xctest',
    nodes: [{ index: 0, type: 'Application', pid: 42 }],
    producer: 'simulator-ax-bridge',
    truncated: false,
    foregroundOwnerApp: { bundleId: appBundleId },
    keyboard: { kind: 'absent', treeBound: true },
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
  if (result.nodes) attachSnapshotViewportEvidence(result.nodes, { kind: 'reported', rect });
  return result;
}

function setup(initial = snapshot()) {
  const controller = new AbortController();
  const sender = { signal: controller.signal, address: simulatorAddressFor(ios) };
  const capture = vi.fn(async () => initial);
  const run = (
    direction: ScrollDirectionInput['direction'] = 'down',
    options: Partial<ScrollDirectionInput['options']> = {},
  ) =>
    scrollOnSimulator(
      {
        direction,
        target: { appBundleId },
        options: { releaseBehavior: 'controlled', ...options },
      },
      sender,
      capture,
    );
  return { run, capture, controller };
}

for (const direction of ['down', 'up'] as const) {
  test(
    'native ' + direction + ' returns the touch-down and distance of one controlled pass',
    async () => {
      const { run } = setup();
      const result = await run(direction);
      expect(result.pixels).toBe(549);
      expect(result.start?.y).toBe(direction === 'down' ? 675 : 169);
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedPid: 42,
          viewport: screen,
          settledScroll: true,
          points: [
            { ...result.start, ms: 0 },
            { x: result.report.x2, y: result.report.y2, ms: DEFAULT_IOS_SCROLL_DURATION_MS },
          ],
        }),
      );
    },
  );
}
test('refresh pulls down slowly inside the selected list', async () => {
  const { run } = setup();
  const containerRect = { x: 5, y: 202, width: 150, height: 301 };
  const result = await run('up', {
    amount: DEFAULT_REFRESH_PULL_AMOUNT,
    durationMs: DEFAULT_REFRESH_PULL_DURATION_MS,
    containerRect,
  });
  const [start, end] = delivered.mock.calls[0]![0].points;
  expect(start!.y).toBeGreaterThan(202);
  expect(end!.y).toBeGreaterThan(start!.y);
  expect(end!.y).toBeLessThan(503);
  expect(end!.ms).toBe(1200);
  expect(result.pixels).toBeLessThan(301);
});

test('each until pass stays inside its selected column and above a docked keyboard', async () => {
  const { run } = setup(snapshot({ keyboard }));
  for (const x of [5, 230]) {
    const containerRect = { x, y: 202, width: 150, height: 600 };
    const result = await run('down', { containerRect });
    expect(result.report).toMatchObject({ keyboardAvoided: true, referenceHeight: 541 });
    for (const point of delivered.mock.calls.at(-1)![0].points) {
      expect(point.x).toBeGreaterThan(x);
      expect(point.x).toBeLessThan(x + 150);
      expect(point.y).toBeGreaterThan(202);
      expect(point.y).toBeLessThan(541);
    }
  }
});

for (const direction of ['left', 'right'] as const) {
  test('native ' + direction + ' keeps the horizontal path inside a rail', async () => {
    await setup(snapshot({ keyboard })).run(direction, {
      containerRect: { x: 20, y: 185, width: 340, height: 80 },
    });
    const [start, end] = delivered.mock.calls[0]![0].points;
    expect(start!.y).toBe(end!.y);
    expect(start!.y).toBeGreaterThan(185);
    expect(start!.y).toBeLessThan(265);
    expect((end!.x - start!.x) * (direction === 'left' ? 1 : -1)).toBeGreaterThan(12);
  });
}

const failures: Record<string, CaptureChanges> = {
  'changed app': { foregroundOwnerApp: { bundleId: 'org.other' } },
  'no process identity': { nodes: [] },
  'missing proof': { foregroundOwnerApp: null },
  'truncated tree': { truncated: true },
  'unknown keyboard': { keyboard: { kind: 'unmeasurable', reason: 'unobserved' } },
  'undocked keyboard': { keyboard: { ...keyboard, frame: { ...keyboard.frame, y: 500 } } },
  'separate keyboard probe': { keyboard: { kind: 'visible', frame: keyboard.frame } },
  'partial keyboard fact': { keyboard: { kind: 'visibility-only', visible: false } },
};
for (const [name, change] of Object.entries(failures)) {
  test(name + ' refuses before sender preparation', async () => {
    await expect(setup(snapshot(change)).run()).rejects.toMatchObject(refused);
    expect(sendSimulatorContact).not.toHaveBeenCalled();
  });
}

const landscape = { x: 0, y: 0, width: 844, height: 390 };
test('landscape requires a hidden keyboard', async () => {
  const frame = { x: 0, y: 210, width: 844, height: 180 };
  await expect(
    setup(snapshot({ keyboard: { ...keyboard, frame } }, landscape)).run(),
  ).rejects.toMatchObject(refused);
});

test('a keyboard leaving no swipe room has its own refusal', async () => {
  const frame = { ...keyboard.frame, y: 100, height: 744 };
  await expect(setup(snapshot({ keyboard: { ...keyboard, frame } })).run()).rejects.toMatchObject({
    details: { dispatched: 'no', reason: 'scroll_keyboard_occludes_surface' },
  });
});

test('refuses a covered start, a list outside the usable lane or a short drag', async () => {
  const { run } = setup(snapshot({ keyboard }));
  for (const options of [
    { startOccluders: [screen] },
    { containerRect: { ...screen, height: 0 } },
    { containerRect: { ...screen, y: 550, height: 200 } },
    { pixels: 10 },
  ])
    await expect(run('down', options)).rejects.toMatchObject(refused);
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test('sender preparation cannot outlive the measured owner, keyboard or viewport', async () => {
  for (const changed of [
    snapshot({ keyboard }),
    snapshot({}, landscape),
    snapshot({ nodes: [{ index: 0, type: 'Application', pid: 43 }] }),
  ]) {
    const { capture, run } = setup();
    capture.mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(changed);
    await expect(run()).rejects.toMatchObject(refused);
  }
  expect(delivered).not.toHaveBeenCalled();
});

test('abort during capture prevents contact', async () => {
  const { controller, run } = setup();
  const pending = run();
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});

test('an uncertain contact is never retried', async () => {
  const error = new Error('transport disconnected');
  vi.mocked(sendSimulatorContact).mockRejectedValueOnce(error);
  await expect(setup().run()).rejects.toBe(error);
  expect(sendSimulatorContact).toHaveBeenCalledTimes(1);
});

test('travel honors the requested duration within the Apple limits', async () => {
  for (const durationMs of [0, 16, 400, 1200, 10000]) {
    await setup().run('up', { durationMs });
    expect(delivered.mock.calls.at(-1)![0].points.map((point) => point.ms)).toEqual([
      0,
      Math.max(16, durationMs),
    ]);
  }
});

test('invalid durations and inertial requests fail before capture', async () => {
  const { run, capture } = setup();
  for (const durationMs of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 10001]) {
    await expect(run('down', { durationMs })).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  }
  await expect(run('up', { releaseBehavior: 'inertial', durationMs: 400 })).rejects.toMatchObject(
    refused,
  );
  expect(capture).not.toHaveBeenCalled();
});

test('uses the padded fallback for a visible list in the top inset', async () => {
  const { run } = setup();
  const result = await run('down', { containerRect: { ...screen, height: 30 } });
  expect(result.report.y1).toBeGreaterThan(30);
  expect(delivered).toHaveBeenCalledOnce();
});

test('abort during final capture prevents contact', async () => {
  const { controller, capture, run } = setup();
  capture.mockResolvedValueOnce(snapshot()).mockImplementationOnce(async () => {
    controller.abort();
    return snapshot();
  });
  await expect(run()).rejects.toMatchObject({ name: 'AbortError' });
  expect(delivered).not.toHaveBeenCalled();
});
