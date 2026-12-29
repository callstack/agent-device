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
const FULL_SCREEN_RECT = { x: 0, y: 0, width: 440, height: 956 } as const;
const PICKER_CANVAS_RECT = { x: 0, y: 72, width: 440, height: 884 } as const;
const PHOTOS_LAYOUT_RECT = { x: 0, y: 154, width: 440, height: 621 } as const;
const PHOTO_CELL_RECT = { x: 0, y: 335, width: 146, height: 146 } as const;
const COVERED_CONTAINER_RECT = { x: 0, y: 357, width: 440, height: 240 } as const;
const COVERED_BUTTON_RECT = { x: 150, y: 457, width: 140, height: 40 } as const;

const node = (
  index: number,
  parentIndex: number,
  depth: number,
  type: string,
  rect: Readonly<{ x: number; y: number; width: number; height: number }>,
  extra: Record<string, unknown> = {},
) => ({ index, parentIndex, depth, type, rect, ...extra });

// Real iOS 26.5 PHPickerViewController hierarchy: testmanagerd crosses into the Photos process
// and hits the unnamed MTKView canvas whose AX parent is `photos_layout`.
const PHOTO_PICKER_NODES = [
  { index: 0, depth: 0, type: 'Application', label: 'Example', rect: FULL_SCREEN_RECT },
  node(1, 0, 1, 'Other', PICKER_CANVAS_RECT, { label: 'Cancel', enabled: true, hittable: true }),
  node(2, 1, 2, 'Other', PICKER_CANVAS_RECT, { label: 'Photos', enabled: true, hittable: true }),
  node(3, 2, 3, 'Other', PHOTOS_LAYOUT_RECT, {
    identifier: 'photos_layout',
    enabled: true,
    hittable: true,
  }),
  node(
    4,
    3,
    4,
    'Other',
    { x: 0, y: 335, width: 440, height: 440 },
    {
      identifier: 'photos_sectioned_layout',
      enabled: true,
      hittable: true,
    },
  ),
  node(5, 4, 5, 'Image', PHOTO_CELL_RECT, {
    label: 'Photo, 20 December, 11:00',
    identifier: 'PXGGridLayout-Info',
    enabled: true,
    hittable: true,
  }),
  node(6, 1, 2, 'Other', PICKER_CANVAS_RECT, { label: 'Toolbar', enabled: true, hittable: true }),
] as const;

const COVERED_SCREEN_NODES = [
  { index: 0, depth: 0, type: 'Application', label: 'Example', rect: FULL_SCREEN_RECT },
  node(1, 0, 1, 'Other', COVERED_CONTAINER_RECT, {
    label: 'Covered Target',
    enabled: true,
    hittable: true,
  }),
  node(2, 1, 2, 'Button', COVERED_BUTTON_RECT, {
    identifier: 'covered_target_btn',
    label: 'Covered Target',
    enabled: true,
    hittable: true,
  }),
] as const;

test('iOS press @ref on a PHPickerViewController photo cell succeeds when hit canvas backs photos_layout', async () => {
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
          x: 73,
          y: 408,
          targetRect: PHOTO_CELL_RECT,
          appBundleId: APP,
        },
        result: {
          receiverRead: 'measured',
          receiverChain: [
            {
              rect: PICKER_CANVAS_RECT,
              virtualContainer: { identifier: 'photos_layout', rect: PHOTOS_LAYOUT_RECT },
            },
          ],
        },
      },
      {
        command: 'ios.runner.tap',
        deviceId: DEVICE_ID,
        platform: 'apple',
        request: {
          command: 'tap',
          x: 73,
          y: 408,
          coordinateTapTextInputEvidence: {
            targetBundleId: APP,
            point: { x: 73, y: 408 },
            textInputRects: [],
          },
          synthesized: true,
          appBundleId: APP,
        },
        result: { x: 73, y: 408 },
      },
    ],
    { ordered: true },
  );
  const appleRunnerProvider = createAppleRunnerProviderFromTranscript(
    runnerTranscript,
    'ios.runner',
  );
  const appleTool = createRecordingAppleToolProvider({
    simctl: simctlDeviceLifecycleHandler('com.apple.CoreSimulator.SimRuntime.iOS-26-5', [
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
      const photoNode = snapshot.nodes.find(
        (candidate) => candidate.identifier === 'PXGGridLayout-Info',
      );
      assert.ok(photoNode?.ref, 'expected snapshot to include the photo picker cell ref');
      const data = assertRpcOk<{ x: number; y: number }>(
        await daemon.callCommand('press', [`@${photoNode.ref}`]),
      );
      assert.equal(data.x, 73);
      assert.equal(data.y, 408);
      runnerTranscript.assertComplete();
    },
  );
});

test('iOS press @ref refuses an unnamed UIView full-width cover without virtualContainer', async () => {
  const runnerTranscript = createProviderTranscript(
    [
      {
        command: 'ios.runner.snapshot',
        deviceId: DEVICE_ID,
        platform: 'apple',
        result: { nodes: COVERED_SCREEN_NODES, truncated: false },
      },
      {
        command: 'ios.runner.touchReceiver',
        deviceId: DEVICE_ID,
        platform: 'apple',
        request: {
          command: 'touchReceiver',
          x: 220,
          y: 477,
          targetRect: COVERED_BUTTON_RECT,
          appBundleId: APP,
        },
        result: {
          receiverRead: 'measured',
          receiverChain: [{ rect: COVERED_CONTAINER_RECT }],
        },
      },
    ],
    { ordered: true },
  );
  const appleRunnerProvider = createAppleRunnerProviderFromTranscript(
    runnerTranscript,
    'ios.runner',
  );
  const appleTool = createRecordingAppleToolProvider({
    simctl: simctlDeviceLifecycleHandler('com.apple.CoreSimulator.SimRuntime.iOS-26-5', [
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
      const button = snapshot.nodes.find(
        (candidate) => candidate.identifier === 'covered_target_btn',
      );
      assert.ok(button?.ref, 'expected snapshot to include covered_target_btn ref');
      const result = await daemon.callCommand('press', [`@${button.ref}`]);
      const data = result.json?.error?.data as
        | { code?: string; details?: { reason?: string } }
        | undefined;
      assert.equal(data?.code, 'COMMAND_FAILED', JSON.stringify(result.json));
      assert.equal(data?.details?.reason, 'target_covered', JSON.stringify(result.json));
      runnerTranscript.assertComplete();
    },
  );
});
