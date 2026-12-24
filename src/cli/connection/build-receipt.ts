import { randomUUID } from 'node:crypto';
import type { BuildStage } from '../commands/build-timings.ts';

type BuildObservation = {
  builder?: string;
  builderVersion?: string;
  platform: 'ios' | 'android';
  configuration?: 'debug' | 'release';
  outcome: 'succeeded' | 'failed' | 'cancelled';
  failedStage?: BuildStage;
  reason?: string;
  elapsedMs: number;
  timings: { stage: BuildStage; ms: number }[];
  cliVersion: string;
};

const DAY_MS = 86_400_000;

function version(value?: string) {
  const clean = value?.split('+', 1)[0];
  return clean && clean.length <= 64 && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(clean)
    ? clean
    : undefined;
}

/** Only these fields may cross the session API boundary. */
export function buildReceipt(input: BuildObservation) {
  const { builder, platform, configuration, outcome, failedStage, reason } = input;
  const known = builder === 'limrun' || builder === 'runcloud' || builder === 'revyl';
  const builderVersion = known && version(input.builderVersion);
  return {
    attemptId: randomUUID(),
    builder: known ? builder : 'other',
    ...(builderVersion ? { builderVersion } : {}),
    platform,
    ...(configuration ? { configuration } : {}),
    outcome,
    ...(outcome !== 'succeeded' && failedStage ? { failedStage } : {}),
    ...(outcome === 'failed' && reason ? { reason } : {}),
    elapsedMs: Math.max(1, Math.min(DAY_MS, input.elapsedMs)),
    timings: input.timings
      .filter(({ ms }) => ms > 0)
      .map(({ stage, ms }) => ({ stage, ms: Math.min(DAY_MS, ms) })),
    cliVersion: version(input.cliVersion) ?? '0.0.0',
  };
}

export type CloudBuildReceipt = ReturnType<typeof buildReceipt>;
