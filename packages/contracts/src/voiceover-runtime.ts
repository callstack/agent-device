import type { Interactor, RunnerContext } from './interactor-types.ts';
import type { RuntimeOperationFact } from './platform-runtime.ts';
import type { SnapshotRuntimeExecution } from './snapshot-runtime.ts';
import type { VoiceOverResult } from './voiceover.ts';

type VoiceOverTarget = Readonly<{
  options?: Readonly<{ appBundleId?: string }>;
  execution?: SnapshotRuntimeExecution;
}>;
export type VoiceOverRuntimeOperations = Readonly<{
  voiceOver(input: VoiceOverTarget): Promise<VoiceOverResult>;
}>;

export function voiceOverRuntimeOperationFacts(fact: RuntimeOperationFact) {
  return Object.freeze({ voiceOver: fact });
}

export async function executeVoiceOver(
  signal: AbortSignal,
  resolveInteractor: (runner: RunnerContext) => Promise<Interactor>,
  input: VoiceOverTarget,
): Promise<VoiceOverResult> {
  signal.throwIfAborted();
  const interactor = await resolveInteractor({
    ...input.execution,
    appBundleId: input.options?.appBundleId,
    signal,
  });
  const { requireInteractorMethod } = await import('./interactor-operation-binding.ts');
  const perform = requireInteractorMethod(interactor.voiceOver, 'voiceover');
  return await perform.call(interactor);
}
