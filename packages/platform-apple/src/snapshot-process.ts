import { runHostPs } from '@agent-device/host-kit/process';
import { runAppleToolCommand } from './core/tool-provider.ts';

export async function readSnapshotTargetProcessStartTime(
  pid: number,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<string | null> {
  const result = await runHostPs([pid], 'lstart=', {
    ...options,
    runCommand: runAppleToolCommand,
  });
  if (result.exitCode !== 0) return null;
  return result.stdout.trim() || null;
}
