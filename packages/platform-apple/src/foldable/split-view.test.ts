import fs from 'node:fs';
import { beforeEach, expect, test, vi } from 'vitest';
import { bindTestCommandHost, createLiveTestHostEnvironment } from '@agent-device/test-kit';

vi.mock('../core/runner-client.ts', () => ({
  runAppleRunnerCommand: vi.fn(async () => ({})),
}));

import type { DeviceInfo } from '@agent-device/kernel/device';
import type { Rect } from '@agent-device/kernel/snapshot';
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
const splitAppWindow = { x: 0, y: 0, width: 470, height: 669 };

beforeEach(() => {
  mockRunner.mockReset();
  mockRunner.mockImplementation(async (_device, command) => {
    if (command.command === 'gestureViewport') {
      return {
        x: splitAppWindow.x,
        y: splitAppWindow.y,
        x2: splitAppWindow.width,
        y2: splitAppWindow.height,
      };
    }
    return {};
  });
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
  appWindow: Rect = splitAppWindow,
) {
  mockRunner.mockImplementation(async (_device, command) => {
    if (command.command === 'gestureViewport') {
      return { x: appWindow.x, y: appWindow.y, x2: appWindow.width, y2: appWindow.height };
    }
    return {};
  });
  const provider = createLocalAppleToolProvider({
    runCommand: async (_command, args) => {
      if (args.slice(0, 4).join(' ') === 'devicectl device info displays') {
        fs.writeFileSync(args.at(-1)!, JSON.stringify(panels));
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  });
  const plan = buildGesturePlan({ intent: 'fling', preset }, viewport, 'ios');
  await withAppleToolProvider(provider, () =>
    createAppleInteractor(device, {}, createLiveTestHostEnvironment()).performGesture!(plan),
  );
}

test('an open foldable simulator sends the Split View drag as a screen-edge touch', async () => {
  await performSplit(simulator(), IPHONE_DUO_OPEN);
  expect(mockRunner).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      command: 'gesture',
      gesturePlan: expect.objectContaining({ contactOrigin: 'screen-edge' }),
    }),
    expect.anything(),
  );
});

test('an open foldable simulator in Split View sends the divider drag as an ordinary timed pan', async () => {
  await performSplit(simulator(), IPHONE_DUO_OPEN, 'split-view-exit', splitAppWindow);
  expect(mockRunner.mock.calls[0]?.[1]).toMatchObject({
    command: 'gestureViewport',
    includesKeyboard: true,
  });
  const command = mockRunner.mock.calls[1]?.[1];
  expect(command).toMatchObject({
    command: 'gesture',
    gesturePlan: { executionProfile: 'timed-pan' },
  });
  expect(command?.gesturePlan).not.toHaveProperty('contactOrigin');
});

test('an open foldable simulator with one full-panel app refuses split-view-exit before any touch', async () => {
  await expect(
    performSplit(simulator(), IPHONE_DUO_OPEN, 'split-view-exit', viewport),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: expect.objectContaining({ reason: 'split_view_unavailable', dispatched: 'no' }),
  });
  expect(mockRunner).toHaveBeenCalledTimes(1);
  expect(mockRunner.mock.calls[0]?.[1]).toMatchObject({ command: 'gestureViewport' });
});

test.each([
  ['a closed foldable simulator', simulator(), IPHONE_DUO_CLOSED, 'split-view-exit'],
  ['a single-panel simulator', simulator(), IPHONE_17_SINGLE_PANEL, 'split-view-left'],
  ['a physical iPhone', IOS_DEVICE, IPHONE_DUO_OPEN, 'split-view-left'],
] as const)('%s refuses Split View before any touch', async (_name, device, panels, preset) => {
  await expect(performSplit(device, panels, preset)).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: expect.objectContaining({ reason: 'split_view_unavailable', dispatched: 'no' }),
  });
  expect(mockRunner).not.toHaveBeenCalled();
});
