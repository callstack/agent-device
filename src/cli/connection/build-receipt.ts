import { randomUUID } from 'node:crypto';
import type { JOB } from '../commands/build-run.ts';
import type { BUILD_REASONS } from '../commands/build-source.ts';
import type { VERIFICATION } from '../commands/build-verify.ts';
import type { BuildStage } from '../commands/build-timings.ts';

type BuildReasons = typeof JOB & typeof BUILD_REASONS & typeof VERIFICATION;

type BuildObservation = {
  builder?: string;
  builderVersion?: string;
  platform: 'ios' | 'android';
  configuration?: 'debug' | 'release';
  outcome: 'succeeded' | 'failed' | 'cancelled';
  failedStage?: BuildStage;
  reason?: BuildReasons[keyof BuildReasons]['reason'];
  elapsedMs: number;
  timings: { stage: BuildStage; ms: number }[];
  cliVersion: string;
};

const DAY_MS = 86_400_000;

function version(value?: string) {
  const match = /^(\d+\.\d+\.\d+)(?:-([^+]*))?$/.exec(value?.split('+', 1)[0] ?? '');
  if (!match || match[1]!.length > 64) return;
  const [full, release, tag] = match;
  return full.length <= 64 &&
    tag &&
    /^(?:alpha|beta|rc|next|dev|nightly|build)(?:[.-]\d+)*$/.test(tag)
    ? full
    : release;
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
