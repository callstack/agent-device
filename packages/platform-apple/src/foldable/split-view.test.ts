import fs from 'node:fs';
import { beforeEach, expect, test, vi } from 'vitest';
import { bindTestCommandHost, createLiveTestHostEnvironment } from '@agent-device/test-kit';

vi.mock('../core/runner-client.ts', () => ({
  runAppleRunnerCommand: vi.fn(async () => ({})),
}));

import type { Rect } from '@agent-device/kernel/snapshot';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { SplitViewSwipePreset } from '@agent-device/contracts/scroll-gesture';
import { buildGesturePlan } from '@agent-device/gestures/gesture-plan';
import { runAppleRunnerCommand } from '../core/runner-client.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../core/tool-provider.ts';
import { createAppleInteractor } from '../interactor.ts';
import { IOS_DEVICE, IOS_SIMULATOR } from '../__tests__/device-fixtures.ts';
import {
  IPHONE_17_SINGLE_PANEL,
  IPHONE_DUO_CLOSED,
  IPHONE_DUO_OPEN,
} from '../__tests__/display-fixtures.ts';

bindTestCommandHost();

const mockRunner = vi.mocked(runAppleRunnerCommand);
const viewport: Rect = { x: 0, y: 0, width: 951, height: 669 };

/** The runner's `gestureViewport` answer for an app whose window fills the whole lit panel. */
const FULL_PANEL_WINDOW = { x: 0, y: 0, x2: 951, y2: 669 };
/** The pane the live Duo read showed for the left app of a Split View: full height, flush left. */
const LEFT_PANE_WINDOW = { x: 0, y: 0, x2: 469, y2: 669 };
/** The mirrored pane: full height, flush with the panel's right edge. */
const RIGHT_PANE_WINDOW = { x: 482, y: 0, x2: 469, y2: 669 };

beforeEach(() => {
  mockRunner.mockClear();
});

/** A fresh simulator id per test: the daemon keeps each simulator's resolved panel count. */
let simulatorCount = 0;
function simulator(): DeviceInfo {
  simulatorCount += 1;
  return { ...IOS_SIMULATOR, id: `${IOS_SIMULATOR.id}-split-${simulatorCount}` };
}

function duoProvider(panels: object) {
  return createLocalAppleToolProvider({
    runCommand: async (_command, args) => {
      if (args.slice(0, 4).join(' ') === 'devicectl device info displays') {
        fs.writeFileSync(args.at(-1)!, JSON.stringify(panels));
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
}

async function performSplit(
  device: DeviceInfo,
  panels: object,
  preset: SplitViewSwipePreset = 'split-view-left',
  appWindow: Record<string, unknown> = FULL_PANEL_WINDOW,
  planViewport: Rect = viewport,
  context: { signal?: AbortSignal } = {},
) {
  mockRunner.mockImplementation(async (_device, command) =>
    command.command === 'gestureViewport' ? appWindow : {},
  );
  const plan = buildGesturePlan({ intent: 'fling', preset }, planViewport, 'ios');
  await withAppleToolProvider(duoProvider(panels), () =>
    createAppleInteractor(device, context, createLiveTestHostEnvironment()).performGesture!(plan),
  );
}

test('an open foldable simulator enters Split View as a screen-edge touch without a window read', async () => {
  await performSplit(simulator(), IPHONE_DUO_OPEN);
  expect(mockRunner).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      command: 'gesture',
      gesturePlan: expect.objectContaining({ contactOrigin: 'screen-edge' }),
    }),
    expect.anything(),
  );
  // The entry preset never pays the divider check's window read.
  expect(mockRunner.mock.calls.some(([, command]) => command.command === 'gestureViewport')).toBe(
    false,
  );
});

test.each([
  ['the left pane', LEFT_PANE_WINDOW, viewport],
  ['the right pane', RIGHT_PANE_WINDOW, viewport],
  [
    'the left pane at a nonzero panel origin',
    { x: 120, y: 40, x2: 469, y2: 669 },
    { x: 120, y: 40, width: 951, height: 669 },
  ],
  [
    'the right pane at a nonzero panel origin',
    { x: 602, y: 40, x2: 469, y2: 669 },
    { x: 120, y: 40, width: 951, height: 669 },
  ],
  ['a pane half a point inside the tolerance', { x: 0.5, y: 0.3, x2: 468, y2: 668.5 }, viewport],
] as const)(
  'a divider drag dispatches as an ordinary timed pan for %s',
  async (_name, appWindow, planViewport) => {
    await performSplit(simulator(), IPHONE_DUO_OPEN, 'split-view-exit', appWindow, planViewport);
    const command = mockRunner.mock.calls.find(([, sent]) => sent.command === 'gesture')?.[1];
    expect(command).toMatchObject({
      command: 'gesture',
      gesturePlan: { executionProfile: 'timed-pan' },
    });
    expect(command?.gesturePlan).not.toHaveProperty('contactOrigin');
  },
);

test.each([
  ['the app fills the lit panel', FULL_PANEL_WINDOW],
  ['a centered sheet', { x: 250, y: 150, x2: 451, y2: 369 }],
  ['a full-width shortened window', { x: 0, y: 120, x2: 951, y2: 429 }],
  ['a window past the panel edge', { x: 0, y: 0, x2: 469, y2: 700 }],
  ['a pane inset past the tolerance', { x: 5, y: 0, x2: 464, y2: 669 }],
] as const)('the divider drag refuses when it reads %s', async (_name, appWindow) => {
  await expect(
    performSplit(simulator(), IPHONE_DUO_OPEN, 'split-view-exit', appWindow),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: {
      reason: 'split_view_unavailable',
      dispatched: 'no',
      // The refusal happens on a correct Duo, so the hint routes into Split View, not at the panel.
      hint: 'Enter Split View first: run gesture swipe split-view-left or split-view-right, then open the second app.',
    },
  });
  // The refusal reads the window once and dispatches no gesture: zero touches.
  expect(mockRunner.mock.calls.map(([, command]) => command.command)).toEqual(['gestureViewport']);
});

test('an unreadable app window refuses the divider drag before any touch', async () => {
  const rejection: unknown = await performSplit(
    simulator(),
    IPHONE_DUO_OPEN,
    'split-view-exit',
    {},
  ).catch((error: unknown) => error);
  expect(rejection).toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: {
      reason: 'split_view_unavailable',
      dispatched: 'no',
      appWindowFrame: 'unreadable',
      hint: 'Take a snapshot to see the screen, then retry.',
    },
    // The read's own failure stays visible as the cause instead of being dropped.
    cause: { code: 'COMMAND_FAILED' },
  });
  expect(mockRunner.mock.calls.map(([, command]) => command.command)).toEqual(['gestureViewport']);
});

test('an abort during the window read keeps the abort error', async () => {
  const controller = new AbortController();
  mockRunner.mockImplementation(async (_device, command) => {
    if (command.command === 'gestureViewport') {
      controller.abort();
      throw controller.signal.reason;
    }
    return {};
  });
  const plan = buildGesturePlan({ intent: 'fling', preset: 'split-view-exit' }, viewport, 'ios');
  await expect(
    withAppleToolProvider(duoProvider(IPHONE_DUO_OPEN), () =>
      createAppleInteractor(
        simulator(),
        { signal: controller.signal },
        createLiveTestHostEnvironment(),
      ).performGesture!(plan),
    ),
  ).rejects.toThrow(/aborted/i);
  expect(mockRunner.mock.calls.map(([, command]) => command.command)).toEqual(['gestureViewport']);
});

test.each([
  ['a closed foldable simulator', simulator(), IPHONE_DUO_CLOSED, 'split-view-exit'],
  ['a single-panel simulator', simulator(), IPHONE_17_SINGLE_PANEL, 'split-view-left'],
  ['a physical iPhone', IOS_DEVICE, IPHONE_DUO_OPEN, 'split-view-left'],
] as const)('%s refuses Split View before any touch', async (_name, device, panels, preset) => {
  await expect(performSplit(device, panels, preset)).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: { reason: 'split_view_unavailable', dispatched: 'no' },
  });
  expect(mockRunner).not.toHaveBeenCalled();
});
