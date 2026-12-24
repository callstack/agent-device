import { mkdtempForTestSync } from '@agent-device/test-kit';
import { beforeAll, onTestFailed } from 'vitest';
import { assertRpcOk } from '../provider-scenarios/assertions.ts';
import {
  FIRST_SCREEN_NODES,
  PROVIDER_SCENARIO_IOS_SIMULATOR,
} from '../provider-scenarios/fixtures.ts';
import {
  createProviderScenarioHarness,
  PROVIDER_SCENARIO_SETUP_TIMEOUT_MS,
  withProviderScenarioResource,
  type ProviderScenarioHarness,
} from '../provider-scenarios/harness.ts';
import {
  createAppleRunnerProviderFromTranscript,
  createRecordingAppleToolProvider,
  simctlDeviceLifecycleHandler,
} from '../provider-scenarios/providers.ts';
import {
  createProviderTranscript,
  type ProviderScenarioProviderEntry,
  type ProviderScenarioTranscript,
} from '../provider-scenarios/transcript.ts';

export const CONTRACT_APP = 'com.example.app';
const CONTRACT_DEVICE_ID = PROVIDER_SCENARIO_IOS_SIMULATOR.id;

// The open opts out of post-open stabilization: the lane proves dispatch shape, and the stabilization
// loop would poll the first capture on a 200ms schedule for a screen nothing here watches. The
// harness's own snapshot is then the first capture after the open and reads the first screen once.
// Each scenario's conversation with the runner follows, exactly as scripted.
const SETTLING_CAPTURE_READS = 1;

// The first daemon in a file also loads the daemon, open, capture and interaction modules, which can
// take most of a scenario's time limit. Loading them here keeps that cost out of the first scenario.
// `find … click` takes both the find and the press route.
beforeAll(async () => {
  const transcript = createProviderTranscript([
    runnerSnapshotEntry(FIRST_SCREEN_NODES),
    runnerSnapshotEntry(FIRST_SCREEN_NODES),
    runnerTapEntry({}),
  ]);
  await withProviderScenarioResource(
    async () => await createContractDaemon(transcript),
    async (daemon) => {
      await openContractApp(daemon);
      assertRpcOk(await daemon.callCommand('find', ['label', 'Row 0', 'click']));
      transcript.assertComplete();
    },
  );
}, PROVIDER_SCENARIO_SETUP_TIMEOUT_MS);

async function openContractApp(
  daemon: Pick<ProviderScenarioHarness, 'callCommand'>,
  options: { saveScript?: boolean | string } = {},
): Promise<void> {
  const open = await daemon.callCommand('open', [CONTRACT_APP], {
    platform: 'ios',
    udid: CONTRACT_DEVICE_ID,
    // The transcript scripts its own snapshot next; the open composes none.
    snapshot: false,
    postGestureStabilization: false,
    ...(options.saveScript !== undefined ? { saveScript: options.saveScript } : {}),
  });
  assertRpcOk(open);
  assertRpcOk(await daemon.callCommand('snapshot'));
}

async function createContractDaemon(
  transcript: ProviderScenarioTranscript,
): Promise<ProviderScenarioHarness> {
  const appleRunnerProvider = createAppleRunnerProviderFromTranscript(transcript, 'ios.runner');
  const appleTool = createRecordingAppleToolProvider({
    simctl: simctlDeviceLifecycleHandler('com.apple.CoreSimulator.SimRuntime.iOS-18-0', [
      { name: PROVIDER_SCENARIO_IOS_SIMULATOR.name, udid: CONTRACT_DEVICE_ID },
    ]),
  });
  return await createProviderScenarioHarness({
    appleRunnerProvider: () => appleRunnerProvider,
    appleToolProvider: () => appleTool.provider,
    deviceInventoryProvider: async () => [PROVIDER_SCENARIO_IOS_SIMULATOR],
    env: { AGENT_DEVICE_CLAIMS_DIR: mkdtempForTestSync('interaction-contract-claims-') },
  });
}

/**
 * Provider-transcript harness for contract scenarios whose path involves the
 * iOS runner (maestro-non-hittable-fallback) or that
 * prove daemon-level response construction. The transcript is the proof
 * vehicle: `assertComplete` after `run` guarantees exactly the scripted
 * runner conversation happened — a path that dispatched differently either
 * consumes an unexpected entry or leaves one behind.
 */
export async function withIosContractDaemon(
  entries: readonly ProviderScenarioProviderEntry[],
  run: (daemon: ProviderScenarioHarness, transcript: ProviderScenarioTranscript) => Promise<void>,
  options: { saveScript?: boolean | string } = {},
): Promise<void> {
  const startedAt = performance.now();
  const timings: Array<{ stage: string; startMs: number; endMs: number }> = [];
  let activeStage = 'create';
  let stageStartedAt = startedAt;
  const enter = (stage: string) => {
    const now = performance.now();
    timings.push({
      stage: activeStage,
      startMs: Math.round(stageStartedAt - startedAt),
      endMs: Math.round(now - startedAt),
    });
    if (timings.length > 8) timings.shift();
    activeStage = stage;
    stageStartedAt = now;
  };
  onTestFailed(() => {
    console.error(
      '[interaction-contract-stage]',
      JSON.stringify({
        activeStage,
        elapsedMs: Math.round(performance.now() - startedAt),
        stageStartedMs: Math.round(stageStartedAt - startedAt),
        timings,
      }),
    );
  });
  const transcript = createProviderTranscript([
    ...Array.from({ length: SETTLING_CAPTURE_READS }, () =>
      runnerSnapshotEntry(FIRST_SCREEN_NODES),
    ),
    ...entries,
  ]);
  const scenarioTranscript: ProviderScenarioTranscript = {
    get calls() {
      return transcript.calls.slice(SETTLING_CAPTURE_READS);
    },
    get remaining() {
      return transcript.remaining;
    },
    assertComplete: () => transcript.assertComplete(),
    next: (command, request, scope) => transcript.next(command, request, scope),
  };
  await withProviderScenarioResource(
    async () => {
      const daemon = await createContractDaemon(transcript);
      return {
        ...daemon,
        callCommand: async (...args: Parameters<ProviderScenarioHarness['callCommand']>) => {
          enter(args[0]);
          return await daemon.callCommand(...args);
        },
        close: async () => {
          enter('cleanup');
          await daemon.close();
        },
      };
    },
    async (daemon) => {
      await openContractApp(daemon, options);
      enter('scenario');
      await run(daemon, scenarioTranscript);
      transcript.assertComplete();
    },
  );
}

export function runnerSnapshotEntry(
  nodes: readonly unknown[],
  result: Record<string, unknown> = {},
): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.snapshot',
    deviceId: CONTRACT_DEVICE_ID,
    platform: 'apple',
    result: { nodes, truncated: false, ...result },
  };
}

export function runnerTapEntry(
  result: Record<string, unknown>,
  request?: Record<string, unknown>,
): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.tap',
    deviceId: CONTRACT_DEVICE_ID,
    platform: 'apple',
    ...(request ? { request } : {}),
    result,
  };
}

export function runnerTypeEntry(
  result: Record<string, unknown>,
  request?: Record<string, unknown>,
): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.type',
    deviceId: CONTRACT_DEVICE_ID,
    platform: 'apple',
    ...(request ? { request } : {}),
    result,
  };
}

export function runnerQuerySelectorEntry(
  result: Record<string, unknown>,
): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.querySelector',
    deviceId: CONTRACT_DEVICE_ID,
    platform: 'apple',
    result,
  };
}

export function runnerLongPressEntry(
  result: Record<string, unknown>,
  request?: Record<string, unknown>,
): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.longPress',
    deviceId: CONTRACT_DEVICE_ID,
    platform: 'apple',
    ...(request ? { request } : {}),
    result,
  };
}

export function runnerGestureViewportEntry(): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.gestureViewport',
    deviceId: CONTRACT_DEVICE_ID,
    platform: 'apple',
    result: { x: 0, y: 0, x2: 400, y2: 800 },
  };
}

export function runnerGestureEntry(
  result: Record<string, unknown> = {},
): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.gesture',
    deviceId: CONTRACT_DEVICE_ID,
    platform: 'apple',
    result,
  };
}

export function runnerTapErrorEntry(error: Error): ProviderScenarioProviderEntry {
  return {
    command: 'ios.runner.tap',
    deviceId: CONTRACT_DEVICE_ID,
    platform: 'apple',
    error,
  };
}
