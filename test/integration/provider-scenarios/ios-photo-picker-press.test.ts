import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertRpcOk } from './assertions.ts';
import { PROVIDER_SCENARIO_IOS_SIMULATOR } from './fixtures.ts';
import { createProviderScenarioHarness, withProviderScenarioResource } from './harness.ts';
import {
  createAppleRunnerProviderFromTranscript,
  createRecordingAppleToolProvider,
  simctlDeviceLifecycleHandler,
} from './providers.ts';
import { createProviderTranscript } from './transcript.ts';

const APP = 'com.example.app';
const DEVICE_ID = PROVIDER_SCENARIO_IOS_SIMULATOR.id;
const FULL_SCREEN_RECT = { x: 0, y: 0, width: 402, height: 874 } as const;
const HOST_VIEW_RECT = { x: 0, y: 72, width: 402, height: 802 } as const;
const PHOTO_CELL_RECT = { x: 0, y: 120, width: 134, height: 134 } as const;

const node = (
  index: number,
  parentIndex: number,
  depth: number,
  type: string,
  rect: Readonly<{ x: number; y: number; width: number; height: number }>,
  extra: Record<string, unknown> = {},
) => ({ index, parentIndex, depth, type, rect, ...extra });

// #5715: PHPickerViewController runs out-of-process, so snapshot lists the remote photo cells
// under the picker's unnamed host view at (0, 72 402x802), while the live hit test at the cell's
// point answers that host view in the app process instead of the cell.
const PHOTO_PICKER_NODES = [
  { index: 0, depth: 0, type: 'Application', label: 'Example', rect: FULL_SCREEN_RECT },
  node(1, 0, 1, 'Window', FULL_SCREEN_RECT),
  node(
    2,
    1,
    2,
    'Button',
    { x: 16, y: 16, width: 70, height: 44 },
    { label: 'Cancel', identifier: 'Cancel', enabled: true, hittable: true },
  ),
  node(3, 1, 2, 'Other', HOST_VIEW_RECT, { enabled: true, hittable: false }),
  node(4, 3, 3, 'Other', HOST_VIEW_RECT, {
    identifier: 'photos_sectioned_layout',
    enabled: true,
    hittable: false,
  }),
  node(5, 4, 4, 'Image', PHOTO_CELL_RECT, {
    label: 'Photo, 30 March 2018, 21:14',
    identifier: 'PXGGridLayout-Info',
    enabled: true,
    hittable: true,
  }),
] as const;

test('iOS press @ref on a PHPickerViewController photo cell succeeds when hit test returns the picker host view', async () => {
  const runnerTranscript = createProviderTranscript(
    [
      {
        command: 'ios.runner.snapshot',
        deviceId: DEVICE_ID,
        platform: 'apple',
        result: { nodes: PHOTO_PICKER_NODES, truncated: false },
      },
      {
        command: 'ios.runner.touchReceiver',
        deviceId: DEVICE_ID,
        platform: 'apple',
        request: {
          command: 'touchReceiver',
          x: 67,
          y: 187,
          targetRect: PHOTO_CELL_RECT,
          appBundleId: APP,
        },
        result: { receiverRead: 'measured', receiverChain: [{ rect: HOST_VIEW_RECT }] },
      },
      {
        command: 'ios.runner.tap',
        deviceId: DEVICE_ID,
        platform: 'apple',
        request: { command: 'tap', x: 67, y: 187, synthesized: true, appBundleId: APP },
        result: { x: 67, y: 187 },
      },
    ],
    { ordered: true },
  );
  const appleRunnerProvider = createAppleRunnerProviderFromTranscript(
    runnerTranscript,
    'ios.runner',
  );
  const appleTool = createRecordingAppleToolProvider({
    simctl: simctlDeviceLifecycleHandler('com.apple.CoreSimulator.SimRuntime.iOS-18-0', [
      { name: PROVIDER_SCENARIO_IOS_SIMULATOR.name, udid: DEVICE_ID },
    ]),
  });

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
      const snapshot = assertRpcOk<{ nodes: Array<{ ref?: string; identifier?: string }> }>(
        await daemon.callCommand('snapshot'),
      );
      const photoNode = snapshot.nodes.find((node) => node.identifier === 'PXGGridLayout-Info');
      assert.ok(photoNode?.ref, 'expected snapshot to include the photo picker cell ref');
      const data = assertRpcOk<{ x: number; y: number }>(
        await daemon.callCommand('press', [`@${photoNode.ref}`]),
      );
      assert.equal(data.x, 67);
      assert.equal(data.y, 187);
      runnerTranscript.assertComplete();
    },
  );
});
