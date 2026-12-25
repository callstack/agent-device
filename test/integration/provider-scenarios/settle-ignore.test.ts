import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertRpcError, assertRpcOk } from './assertions.ts';
import { FIRST_SCREEN_NODES, PROVIDER_SCENARIO_IOS_SIMULATOR } from './fixtures.ts';
import {
  createProviderScenarioHarness,
  PROVIDER_SCENARIO_SETUP_TIMEOUT_MS,
  withProviderScenarioResource,
} from './harness.ts';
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
    label: 'Start',
    hittable: true,
    rect: { x: 100, y: 300, width: 200, height: 44 },
  },
];

function tickingSettledNodes(tick: number) {
  return [
    {
      index: 0,
      type: 'Application',
      label: 'Example',
      rect: { x: 0, y: 0, width: 400, height: 800 },
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'StaticText',
      identifier: 'countdown_pill',
      label: `04:${String(60 - tick).padStart(2, '0')} left`,
      rect: { x: 100, y: 180, width: 160, height: 32 },
    },
    {
      index: 2,
      parentIndex: 0,
      type: 'Button',
      label: 'Pause',
      hittable: true,
      rect: { x: 100, y: 300, width: 200, height: 44 },
    },
  ];
}

function snapshotEntry(nodes: readonly unknown[]): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.snapshot',
    deviceId: DEVICE_ID,
    platform: 'apple',
    result: { nodes, truncated: false },
  };
}

function tickingSnapshotEntry(): ProviderScenarioProviderEntry {
  let tick = 0;
  return {
    command: 'ios.runner.snapshot',
    deviceId: DEVICE_ID,
    platform: 'apple',
    repeat: true,
    result: () => {
      tick += 1;
      return { nodes: tickingSettledNodes(tick), truncated: false };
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

test(
  'Provider-backed integration press --settle --settle-ignore settles over a ticking volatile node',
  { timeout: PROVIDER_SCENARIO_SETUP_TIMEOUT_MS },
  async () => {
    const runnerTranscript = createProviderTranscript([
      snapshotEntry(FIRST_SCREEN_NODES),
      snapshotEntry(FIRST_SCREEN_NODES),
      snapshotEntry(BEFORE_NODES),
      snapshotEntry(BEFORE_NODES),
      tapEntry(200, 322),
      tickingSnapshotEntry(),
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
        assertRpcOk(await daemon.callCommand('open', [APP], { platform: 'ios', udid: DEVICE_ID }));
        assertRpcOk(await daemon.callCommand('snapshot'));
        assertRpcOk(await daemon.callCommand('snapshot', [], { snapshotInteractiveOnly: true }));

        assertRpcError(
          await daemon.callCommand('press', ['label=Start'], {
            settleIgnore: 'id="countdown_pill"',
          }),
          400,
          'INVALID_ARGS',
          /--settle-ignore requires --settle/,
        );

        assertRpcError(
          await daemon.callCommand('press', ['label=Start'], {
            settle: true,
            settleIgnore: 'unknown="countdown_pill"',
          }),
          400,
          'INVALID_ARGS',
          /invalid --settle-ignore selector/i,
        );

        const press = assertRpcOk(
          await daemon.callCommand('press', ['label=Start'], {
            settle: true,
            settleQuietMs: 25,
            settleIgnore: 'id="countdown_pill"',
            timeoutMs: 10_000,
          }),
        );
        const settle = press.settle as {
          settled: boolean;
          captures: number;
          diff?: {
            summary: { additions: number; removals: number; unchanged: number };
            lines: Array<{ kind: string; text: string; ref?: string }>;
          };
        };
        assert.equal(settle.settled, true);
        assert.ok(settle.captures >= 2);
        assert.ok(
          settle.diff?.lines.some((line) => line.kind === 'added' && /Pause/.test(line.text)),
        );
        assert.ok(
          settle.diff?.lines.some((line) => line.kind === 'added' && /04:5\d left/.test(line.text)),
        );

        runnerTranscript.assertComplete();
      },
    );
  },
);
