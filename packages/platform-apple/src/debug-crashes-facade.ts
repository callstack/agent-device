import type { DebugCrashesResult } from '@agent-device/contracts/observability';
import type { PullCrashArtifactsOptions } from './core/debug-crashes.ts';

export async function pullCrashArtifacts(
  options: PullCrashArtifactsOptions,
): Promise<DebugCrashesResult> {
  const { pullCrashArtifacts: run } = await import('./core/debug-crashes.ts');
  return await run(options);
}
