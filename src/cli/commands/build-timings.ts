import { BUILDER_STAGES } from '@agent-device/plugins/contract';
import { startStageTimings } from '../stage-timings.ts';

type BuilderStage = (typeof BUILDER_STAGES)[number];
export type BuildStage = BuilderStage | 'staging' | 'installing' | 'opening' | 'verifying';

export function startBuildTimings() {
  const clock = startStageTimings<BuildStage>();
  let last: BuildStage | undefined = 'staging';
  let end = clock.begin(last);
  let builderFinished = false;
  function stage(name: BuildStage) {
    end();
    last = name;
    end = clock.begin(name);
  }
  return {
    stage,
    elapsedMs: clock.elapsedMs,
    lastStage: () => last,
    staged() {
      last = undefined;
    },
    end: () => end(),
    entries: clock.includingRunning,
    pluginStage(name?: BuilderStage) {
      if (builderFinished) return;
      if (name === undefined) end();
      else if (BUILDER_STAGES.includes(name)) stage(name);
    },
    endBuilder() {
      builderFinished = true;
      end();
    },
    summary() {
      const seconds = (ms: number) => (ms / 1000).toFixed(1) + 's';
      const longest = clock
        .entries()
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 2);
      const parts = longest.map(({ stage, ms }) => stage + ' ' + seconds(ms));
      return `Total ${seconds(clock.elapsedMs())} (${parts.join(', ')})`;
    },
  };
}

export type BuildTimings = ReturnType<typeof startBuildTimings>;
