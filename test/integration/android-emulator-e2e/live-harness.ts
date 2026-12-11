import fs from 'node:fs';
import { writeSnapshotEvidence } from './snapshot-evidence.ts';
import path from 'node:path';

import {
  createLiveDeviceContext,
  createLiveDeviceHarness,
  type LiveRunCli,
  requiredEnv,
  type LiveDeviceContext,
} from '../live-device-e2e/runtime.ts';
import type { AndroidEmulatorBehaviorId } from './behavior-coverage.ts';
import { liveCommandsForScenario } from './coverage.ts';
import { readAndroidDeviceEvidence } from './device-evidence.ts';
import { liveBehaviorsForScenario, writeCoverageReport } from './live-coverage-report.ts';

export { assertCoverageComplete, writeCoverageReport } from './live-coverage-report.ts';

export type Tier = 'smoke' | 'full';

export type LiveContext = LiveDeviceContext<AndroidEmulatorBehaviorId> & {
  appId: string;
  appPath: string;
  serial: string;
  tier: Tier;
};

export function createContext(): LiveContext {
  const tier = requiredEnv('AGENT_DEVICE_ANDROID_E2E_TIER', 'AGENT_DEVICE_ANDROID_E2E');
  assertTier(tier);
  return {
    ...createLiveDeviceContext<AndroidEmulatorBehaviorId>({
      artifactRoot: 'test/artifacts/android-emulator',
      session: `android-e2e-${process.pid.toString(36)}`,
    }),
    appId: requiredEnv('AGENT_DEVICE_FIXTURE_APP_ID', 'AGENT_DEVICE_ANDROID_E2E'),
    appPath: requiredEnv('AGENT_DEVICE_FIXTURE_APP_PATH', 'AGENT_DEVICE_ANDROID_E2E'),
    serial: requiredEnv('AGENT_DEVICE_ANDROID_SERIAL', 'AGENT_DEVICE_ANDROID_E2E'),
    tier,
  };
}

/**
 * Builds the Android live harness. `overrides.runCli` is the harness-owned CLI runner injection:
 * harness-level regressions script a device through it and run a scenario via `runScenario`.
 */
export function createAndroidLiveHarness(overrides: { runCli?: LiveRunCli } = {}) {
  return createLiveDeviceHarness<LiveContext, AndroidEmulatorBehaviorId>({
    behaviorsForScenario: liveBehaviorsForScenario,
    commandsForScenario: liveCommandsForScenario,
    deviceEvidence: (context) => readAndroidDeviceEvidence(context),
    // Seven adb reads, two of them dumpsys: the default bound would drop the whole file,
    // including the crash stack, on a loaded runner.
    deviceEvidenceTimeoutMs: 25_000,
    commonFlags: (context, args) => [
      ...args,
      '--platform',
      'android',
      '--serial',
      context.serial,
      '--session',
      context.session,
      '--daemon-server-mode',
      'dual',
      ...(args.includes('--json') ? [] : ['--json']),
    ],
    writeCoverageReport,
    ...(overrides.runCli === undefined ? {} : { runCli: overrides.runCli }),
  });
}

export const androidLiveHarness = createAndroidLiveHarness();

export type AndroidLiveHarness = ReturnType<typeof createAndroidLiveHarness>;

export const {
  runScenario,
  runStep,
  sessionExists,
  verifyBehavior,
  verifyCommand,
  verifyNestedCommand: verifyNestedReplayCommand,
} = androidLiveHarness;

export async function cleanupSession(context: LiveContext): Promise<void> {
  const failures: unknown[] = [];
  if (context.tier === 'full') {
    for (const [step, args] of [
      ['bind fixture before Android permission reset', ['open', context.appId]],
      ['reset Android microphone permission', ['settings', 'permission', 'reset', 'microphone']],
      ['reset Android time zone', ['settings', 'timezone', 'reset']],
      ['reset Android locale', ['settings', 'locale', 'reset']],
    ] as const) {
      try {
        await runStep(context, `cleanup: ${step}`, [...args]);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (context.sessionOpen) {
    for (const [step, args] of [
      ['restore portrait orientation', ['orientation', 'portrait']],
      ['close fixture session', ['close']],
    ] as const) {
      try {
        await runStep(context, `cleanup: ${step}`, [...args]);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 0) return;
  const errorPath = path.join(context.artifactDir, 'cleanup-error.txt');
  fs.writeFileSync(errorPath, failures.map(String).join('\n\n'));
  throw new AggregateError(failures, `Android E2E cleanup failed; details: ${errorPath}`);
}

function assertTier(value: string): asserts value is Tier {
  if (value === 'smoke' || value === 'full') return;
  throw new Error(`unsupported Android E2E tier: ${value}`);
}

export async function captureDiagnosticSnapshot(
  context: LiveContext,
  name: 'preflight' | 'catalog',
  step: string,
) {
  const startedAtMs = Date.now();
  return await runStep(context, step, ['snapshot', '-i', '--debug'], {
    observeResult: (result) =>
      writeSnapshotEvidence(
        context.artifactDir,
        name,
        context.session,
        startedAtMs,
        Date.now(),
        result,
      ),
  });
}
