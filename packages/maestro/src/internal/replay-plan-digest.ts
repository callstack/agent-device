import { createHash } from 'node:crypto';
import type { MaestroReplayPlanStep } from './replay-plan-types.ts';
import { canonicalJson } from './shared.ts';

export function computeMaestroReplayPlanDigest(plan: {
  readonly platform?: string;
  readonly target?: string;
  readonly runtimeHints?: Readonly<Record<string, unknown>>;
  readonly initialStaticEnv: Readonly<Record<string, unknown>>;
  readonly steps: readonly MaestroReplayPlanStep[];
}): string {
  const canonical = {
    version: 2,
    platform: plan.platform ?? null,
    target: plan.target ?? null,
    runtimeHints: plan.runtimeHints ?? null,
    initialStaticEnv: plan.initialStaticEnv,
    steps: plan.steps.map(digestedStep),
  };
  return createHash('sha256').update(canonicalJson(canonical), 'utf8').digest('hex');
}

function digestedStep(step: MaestroReplayPlanStep): unknown {
  const { endsFlowsOfLength: _timing, ...digested } = step;
  return 'body' in digested ? { ...digested, body: digested.body.map(digestedStep) } : digested;
}
