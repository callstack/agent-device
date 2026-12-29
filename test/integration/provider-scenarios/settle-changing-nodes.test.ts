import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertRpcError, assertRpcOk } from './assertions.ts';
import { FIRST_SCREEN_NODES, PROVIDER_SCENARIO_IOS_SIMULATOR } from './fixtures.ts';
import { createProviderScenarioHarness, withProviderScenarioResource } from './harness.ts';
import {
  createAppleRunnerProviderFromTranscript,
  createRecordingAppleToolProvider,
  simctlDeviceLifecycleHandler,
} from './providers.ts';
import { createProviderTranscript, type ProviderScenarioProviderEntry } from './transcript.ts';

const APP = 'com.example.app';
const DEVICE_ID = PROVIDER_SCENARIO_IOS_SIMULATOR.id;

const BEFORE_NODES = [
  {
    index: 0,
    type: 'Application',
    label: 'Example',
    rect: { x: 0, y: 0, width: 400, height: 800 },
  },
  {
    index: 1,
    parentIndex: 0,
    type: 'Button',
    label: 'Continue',
    hittable: true,
    rect: { x: 100, y: 300, width: 200, height: 44 },
  },
  {
    index: 2,
    parentIndex: 0,
    type: 'Button',
    label: 'Cancel',
    hittable: true,
    rect: { x: 100, y: 400, width: 200, height: 44 },
  },
];

function snapshotEntry(nodes: readonly unknown[]): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.snapshot',
    deviceId: DEVICE_ID,
    platform: 'apple',
    result: { nodes, truncated: false },
  };
}

function changingSnapshotEntry(nodes: (label: string) => unknown[]): ProviderScenarioProviderEntry {
  let capture = 0;
  return {
    command: 'ios.runner.snapshot',
    deviceId: DEVICE_ID,
    platform: 'apple',
    repeat: true,
    result: () => {
      capture += 1;
      return { nodes: nodes(`00:0${capture}`), truncated: false };
    },
  };
}

function tapEntry(x: number, y: number): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.tap',
    deviceId: DEVICE_ID,
    platform: 'apple',
    result: { x, y },
  };
}

test('Provider-backed integration never-settled press --settle and wait stable name changing nodes', async () => {
  const tickingNodes = (label: string) => [
    {
      index: 0,
      type: 'Application',
      label: 'Example',
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'Button',
      label: 'Continue',
      hittable: true,
      rect: { x: 100, y: 300, width: 200, height: 44 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'Button',
      label: 'Cancel',
      hittable: true,
      rect: { x: 100, y: 400, width: 200, height: 44 },
    },
    {
      index: 3,
      parentIndex: 0,
      type: 'Button',
      label,
      hittable: true,
      rect: { x: 100, y: 500, width: 200, height: 44 },
    },
  ];
  const runnerTranscript = createProviderTranscript([
    snapshotEntry(FIRST_SCREEN_NODES),
    snapshotEntry(FIRST_SCREEN_NODES),
    snapshotEntry(BEFORE_NODES),
    snapshotEntry(BEFORE_NODES),
    tapEntry(200, 322),
    changingSnapshotEntry(tickingNodes),
  ]);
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
        }),
      );
      assertRpcOk(
        await daemon.callCommand('snapshot', [], {
          snapshotInteractiveOnly: true,
        }),
      );

      const press = await daemon.callCommand('press', ['label=Continue'], {
        settle: true,
        settleQuietMs: 25,
        timeoutMs: 300,
      });
      const pressData = assertRpcOk(press);
      const settle = pressData.settle as {
        settled: boolean;
        refsGeneration?: number;
        diff?: unknown;
        changingNodes?: Array<{ ref?: string; label?: string }>;
      };
      assert.equal(settle.settled, false);
      assert.equal(settle.refsGeneration, undefined);
      assert.equal(settle.diff, undefined);
      assert.equal(settle.changingNodes?.length, 1);
      assert.equal(settle.changingNodes?.[0]?.ref, 'e4');
      assert.match(settle.changingNodes?.[0]?.label ?? '', /^00:0\d+$/);

      const waitStable = await daemon.callCommand('wait', ['stable', '25', '300']);
      const waitErrorData = assertRpcError(
        waitStable,
        500,
        'COMMAND_FAILED',
        /wait timed out waiting for a stable UI/,
      );
      const details = waitErrorData.details as
        | {
            reason?: string;
            changingNodes?: Array<{ ref?: string; label?: string }>;
          }
        | undefined;
      assert.equal(details?.reason, 'wait_stable_timeout');
      assert.equal(details?.changingNodes?.length, 1);
      assert.equal(details?.changingNodes?.[0]?.ref, 'e4');
      assert.match(details?.changingNodes?.[0]?.label ?? '', /^00:0\d+$/);

      runnerTranscript.assertComplete();
    },
  );
});
