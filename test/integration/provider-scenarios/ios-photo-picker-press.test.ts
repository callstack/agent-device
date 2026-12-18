import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AppleRunnerProvider, RunnerCommand } from '@agent-device/apple-runner';
import { assertRpcError, assertRpcOk } from './assertions.ts';
import { PROVIDER_SCENARIO_IOS_SIMULATOR } from './fixtures.ts';
import { createProviderScenarioHarness, withProviderScenarioResource } from './harness.ts';
import {
  createAppleRunnerProviderFromTranscript,
  createRecordingAppleToolProvider,
  simctlDeviceLifecycleHandler,
} from './providers.ts';
import {
  createProviderTranscript,
  type ProviderScenarioProviderEntry,
  type ProviderScenarioTranscript,
} from './transcript.ts';

const APP = 'com.example.app';
const DEVICE_ID = PROVIDER_SCENARIO_IOS_SIMULATOR.id;
const FULL_SCREEN_RECT = { x: 0, y: 0, width: 402, height: 874 } as const;
const HOST_VIEW_RECT = { x: 0, y: 72, width: 402, height: 802 } as const;
const PHOTO_CELL_RECT = { x: 0, y: 120, width: 134, height: 134 } as const;
const BUTTON_RECT = { x: 24, y: 200, width: 120, height: 44 } as const;

// #5715: PHPickerViewController runs out-of-process, so snapshot lists the remote photo cells
// under the picker's unnamed host view at (0, 72 402x802), while the live hit test at the cell's
// point answers that host view in the app process instead of the cell.
const PHOTO_PICKER_NODES = [
  {
    index: 0,
    depth: 0,
    type: 'Application',
    label: 'Example',
    rect: FULL_SCREEN_RECT,
  },
  {
    index: 1,
    parentIndex: 0,
    depth: 1,
    type: 'Window',
    rect: FULL_SCREEN_RECT,
  },
  {
    index: 2,
    parentIndex: 1,
    depth: 2,
    type: 'Button',
    label: 'Cancel',
    identifier: 'Cancel',
    enabled: true,
    hittable: true,
    rect: { x: 16, y: 16, width: 70, height: 44 },
  },
  {
    index: 3,
    parentIndex: 1,
    depth: 2,
    type: 'Other',
    enabled: true,
    hittable: false,
    rect: HOST_VIEW_RECT,
  },
  {
    index: 4,
    parentIndex: 3,
    depth: 3,
    type: 'Other',
    identifier: 'photos_sectioned_layout',
    enabled: true,
    hittable: false,
    rect: HOST_VIEW_RECT,
  },
  {
    index: 5,
    parentIndex: 4,
    depth: 4,
    type: 'Image',
    label: 'Photo, 30 March 2018, 21:14',
    identifier: 'PXGGridLayout-Info',
    enabled: true,
    hittable: true,
    rect: PHOTO_CELL_RECT,
  },
] as const;

function snapshotEntry(nodes: readonly unknown[]): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.snapshot',
    deviceId: DEVICE_ID,
    platform: 'apple',
    result: { nodes, truncated: false },
  };
}

function touchReceiverEntry(
  x: number,
  y: number,
  targetRect: { x: number; y: number; width: number; height: number },
  receiverChain: readonly { rect: { x: number; y: number; width: number; height: number } }[],
): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.touchReceiver',
    deviceId: DEVICE_ID,
    platform: 'apple',
    request: {
      command: 'touchReceiver',
      x,
      y,
      targetRect,
      appBundleId: APP,
    },
    result: {
      receiverRead: 'measured',
      receiverChain,
    },
  };
}

function tapEntry(x: number, y: number): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.tap',
    deviceId: DEVICE_ID,
    platform: 'apple',
    request: {
      command: 'tap',
      x,
      y,
      synthesized: true,
      appBundleId: APP,
    },
    result: { x, y },
  };
}

function stripCommandId(command: RunnerCommand): RunnerCommand {
  if (command.commandId === undefined) return command;
  const normalized = { ...command };
  delete normalized.commandId;
  return normalized;
}

function createRunnerProviderRecordingTouchReceiver(
  transcript: ProviderScenarioTranscript,
): AppleRunnerProvider {
  const scriptedRunner = createAppleRunnerProviderFromTranscript(transcript, 'ios.runner');
  return {
    ...scriptedRunner,
    runCommand: async (device, command, options) => {
      if (command.command === 'touchReceiver') {
        return transcript.next('ios.runner.touchReceiver', stripCommandId(command), {
          deviceId: device.id,
          platform: device.platform,
        }) as Record<string, unknown>;
      }
      return await scriptedRunner.runCommand(device, command, options);
    },
  };
}

function createSimctlToolProvider() {
  return createRecordingAppleToolProvider({
    simctl: simctlDeviceLifecycleHandler('com.apple.CoreSimulator.SimRuntime.iOS-18-0', [
      { name: PROVIDER_SCENARIO_IOS_SIMULATOR.name, udid: DEVICE_ID },
    ]),
  });
}

test('iOS press @ref on a PHPickerViewController photo cell succeeds when hit test returns the picker host view', async () => {
  const runnerTranscript = createProviderTranscript(
    [
      snapshotEntry(PHOTO_PICKER_NODES),
      touchReceiverEntry(67, 187, PHOTO_CELL_RECT, [{ rect: HOST_VIEW_RECT }]),
      tapEntry(67, 187),
    ],
    { ordered: true },
  );
  const appleRunnerProvider = createRunnerProviderRecordingTouchReceiver(runnerTranscript);
  const appleTool = createSimctlToolProvider();

  await withProviderScenarioResource(
    async () =>
      await createProviderScenarioHarness({
        appleRunnerProvider: () => appleRunnerProvider,
        appleToolProvider: () => appleTool.provider,
        deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
      }),
    async (daemon) => {
      assertRpcOk(
        await daemon.callCommand('open', [APP], {
          platform: 'ios',
          udid: DEVICE_ID,
          snapshot: false,
          postGestureStabilization: false,
        }),
      );

      const snapshot = assertRpcOk<{
        nodes: Array<{ ref?: string; identifier?: string; label?: string }>;
      }>(await daemon.callCommand('snapshot'));
      const photoNode = snapshot.nodes.find((node) => node.identifier === 'PXGGridLayout-Info');
      assert.ok(photoNode?.ref, 'expected snapshot to include the photo picker cell ref');

      const press = await daemon.callCommand('press', [`@${photoNode.ref}`]);
      const data = assertRpcOk<{ x: number; y: number }>(press);
      assert.equal(data.x, 67);
      assert.equal(data.y, 187);

      runnerTranscript.assertComplete();
    },
  );
});

test('iOS press @ref refuses a full-frame unnamed overlay even when the target sits under a full-frame unnamed Other ancestor', async () => {
  const nodes = [
    { index: 0, depth: 0, type: 'Application', label: 'Example', rect: FULL_SCREEN_RECT },
    { index: 1, parentIndex: 0, depth: 1, type: 'Window', rect: FULL_SCREEN_RECT },
    {
      index: 2,
      parentIndex: 1,
      depth: 2,
      type: 'Other',
      enabled: true,
      hittable: false,
      rect: FULL_SCREEN_RECT,
    },
    {
      index: 3,
      parentIndex: 2,
      depth: 3,
      type: 'Button',
      label: 'Continue',
      identifier: 'continue-button',
      enabled: true,
      hittable: true,
      rect: BUTTON_RECT,
    },
  ] as const;
  const runnerTranscript = createProviderTranscript(
    [snapshotEntry(nodes), touchReceiverEntry(84, 222, BUTTON_RECT, [{ rect: FULL_SCREEN_RECT }])],
    { ordered: true },
  );
  const appleRunnerProvider = createRunnerProviderRecordingTouchReceiver(runnerTranscript);
  const appleTool = createSimctlToolProvider();

  await withProviderScenarioResource(
    async () =>
      await createProviderScenarioHarness({
        appleRunnerProvider: () => appleRunnerProvider,
        appleToolProvider: () => appleTool.provider,
        deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
      }),
    async (daemon) => {
      assertRpcOk(
        await daemon.callCommand('open', [APP], {
          platform: 'ios',
          udid: DEVICE_ID,
          snapshot: false,
          postGestureStabilization: false,
        }),
      );

      const snapshot = assertRpcOk<{
        nodes: Array<{ ref?: string; identifier?: string }>;
      }>(await daemon.callCommand('snapshot'));
      const button = snapshot.nodes.find((node) => node.identifier === 'continue-button');
      assert.ok(button?.ref, 'expected snapshot to include the button ref');

      const press = await daemon.callCommand('press', [`@${button.ref}`]);
      const errorData = assertRpcError(press, 500, 'COMMAND_FAILED', /covered/i);
      const details = errorData.details as Record<string, unknown> | undefined;
      assert.equal(details?.reason, 'target_covered');
      assert.equal(details?.dispatched, 'no');

      runnerTranscript.assertComplete();
    },
  );
});

test('iOS press @ref refuses an unnamed overlay sharing a sub-viewport frame with an unnamed Other ancestor when a sibling shares that frame', async () => {
  const nodes = [
    { index: 0, depth: 0, type: 'Application', label: 'Example', rect: FULL_SCREEN_RECT },
    { index: 1, parentIndex: 0, depth: 1, type: 'Window', rect: FULL_SCREEN_RECT },
    {
      index: 2,
      parentIndex: 1,
      depth: 2,
      type: 'Other',
      enabled: true,
      hittable: false,
      rect: HOST_VIEW_RECT,
    },
    {
      index: 3,
      parentIndex: 2,
      depth: 3,
      type: 'Image',
      label: 'Photo, 30 March 2018, 21:14',
      identifier: 'PXGGridLayout-Info',
      enabled: true,
      hittable: true,
      rect: PHOTO_CELL_RECT,
    },
    {
      index: 4,
      parentIndex: 1,
      depth: 2,
      type: 'Other',
      enabled: true,
      hittable: true,
      rect: HOST_VIEW_RECT,
    },
  ] as const;
  const runnerTranscript = createProviderTranscript(
    [
      snapshotEntry(nodes),
      touchReceiverEntry(67, 187, PHOTO_CELL_RECT, [{ rect: HOST_VIEW_RECT }]),
    ],
    { ordered: true },
  );
  const appleRunnerProvider = createRunnerProviderRecordingTouchReceiver(runnerTranscript);
  const appleTool = createSimctlToolProvider();

  await withProviderScenarioResource(
    async () =>
      await createProviderScenarioHarness({
        appleRunnerProvider: () => appleRunnerProvider,
        appleToolProvider: () => appleTool.provider,
        deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
      }),
    async (daemon) => {
      assertRpcOk(
        await daemon.callCommand('open', [APP], {
          platform: 'ios',
          udid: DEVICE_ID,
          snapshot: false,
          postGestureStabilization: false,
        }),
      );

      const snapshot = assertRpcOk<{
        nodes: Array<{ ref?: string; identifier?: string }>;
      }>(await daemon.callCommand('snapshot'));
      const photoNode = snapshot.nodes.find((node) => node.identifier === 'PXGGridLayout-Info');
      assert.ok(photoNode?.ref, 'expected snapshot to include the photo cell ref');

      const press = await daemon.callCommand('press', [`@${photoNode.ref}`]);
      const errorData = assertRpcError(press, 500, 'COMMAND_FAILED', /covered/i);
      const details = errorData.details as Record<string, unknown> | undefined;
      assert.equal(details?.reason, 'target_covered');
      assert.equal(details?.dispatched, 'no');

      runnerTranscript.assertComplete();
    },
  );
});
