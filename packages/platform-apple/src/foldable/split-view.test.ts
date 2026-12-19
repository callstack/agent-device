import fs from 'node:fs';
import { beforeEach, expect, test, vi } from 'vitest';
import { bindTestCommandHost, createLiveTestHostEnvironment } from '@agent-device/test-kit';

vi.mock('../core/runner-client.ts', () => ({
  runAppleRunnerCommand: vi.fn(async () => ({})),
}));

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
const viewport = { x: 0, y: 0, width: 951, height: 669 };

/** The runner's `gestureViewport` answer for an app whose window fills the whole lit panel. */
const FULL_PANEL_WINDOW = { x: 0, y: 0, x2: 951, y2: 669 };
/** The same runner read while a second app shares the panel: the window covers one half. */
const SPLIT_WINDOW = { x: 0, y: 0, x2: 475, y2: 669 };

beforeEach(() => {
  mockRunner.mockClear();
});

/** A fresh simulator id per test: the daemon keeps each simulator's resolved panel count. */
let simulatorCount = 0;
function simulator(): DeviceInfo {
  simulatorCount += 1;
  return { ...IOS_SIMULATOR, id: `${IOS_SIMULATOR.id}-split-${simulatorCount}` };
}

async function performSplit(
  device: DeviceInfo,
  panels: object,
  preset: SplitViewSwipePreset = 'split-view-left',
  appWindow: object = FULL_PANEL_WINDOW,
) {
  const provider = createLocalAppleToolProvider({
    runCommand: async (_command, args) => {
      if (args.slice(0, 4).join(' ') === 'devicectl device info displays') {
        fs.writeFileSync(args.at(-1)!, JSON.stringify(panels));
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  mockRunner.mockImplementation(async (_device, command) =>
    command.command === 'gestureViewport' ? appWindow : {},
  );
  const plan = buildGesturePlan({ intent: 'fling', preset }, viewport, 'ios');
  await withAppleToolProvider(provider, () =>
    createAppleInteractor(device, {}, createLiveTestHostEnvironment()).performGesture!(plan),
  );
}

test('an open foldable simulator enters Split View from a full-panel app as a screen-edge touch', async () => {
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

test('an open foldable simulator sends the divider drag as an ordinary timed pan when a second app shares the panel', async () => {
  await performSplit(simulator(), IPHONE_DUO_OPEN, 'split-view-exit', SPLIT_WINDOW);
  const command = mockRunner.mock.calls.find(([, sent]) => sent.command === 'gesture')?.[1];
  expect(command).toMatchObject({
    command: 'gesture',
    gesturePlan: { executionProfile: 'timed-pan' },
  });
  expect(command?.gesturePlan).not.toHaveProperty('contactOrigin');
});

test('an open foldable simulator refuses the divider drag when the app fills the lit panel', async () => {
  await expect(performSplit(simulator(), IPHONE_DUO_OPEN, 'split-view-exit')).rejects.toMatchObject(
    {
      code: 'UNSUPPORTED_OPERATION',
      details: { reason: 'split_view_unavailable', dispatched: 'no' },
    },
  );
  // The refusal reads the window once and dispatches no gesture: zero touches.
  expect(mockRunner.mock.calls.map(([, command]) => command.command)).toEqual(['gestureViewport']);
});

test('an unreadable app window refuses the divider drag before any touch', async () => {
  await expect(
    performSplit(simulator(), IPHONE_DUO_OPEN, 'split-view-exit', {}),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: { reason: 'split_view_unavailable', dispatched: 'no' },
  });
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
