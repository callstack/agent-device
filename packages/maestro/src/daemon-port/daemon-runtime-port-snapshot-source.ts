import { AppError } from '@agent-device/kernel/errors';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { attachSnapshotClickabilityEvidence } from '@agent-device/contracts/capture';
import {
  MAESTRO_RUNTIME_ADAPTER_POLICY,
  type MaestroObservationIdentity,
} from '@agent-device/maestro';
import {
  waitForTypedSnapshotStability,
  type MaestroSnapshotReader,
  type MaestroSnapshotSource,
} from './daemon-runtime-port-observation.ts';
import { invokeMaestroPublicOperation } from './daemon-runtime-port-support.ts';
import type { CreateDaemonMaestroRuntimeOperationsOptions } from './daemon-runtime-port-support.ts';

export function createDaemonMaestroSnapshotSource(
  options: CreateDaemonMaestroRuntimeOperationsOptions,
): MaestroSnapshotSource {
  let cached:
    | {
        generation: number;
        snapshot: SnapshotState;
        capturedAt: number;
        observationIdentity?: MaestroObservationIdentity;
      }
    | undefined;
  let primed: { generation: number; snapshot: SnapshotState; capturedAt: number } | undefined;
  let invalidatedBaseline: { generation: number; snapshot: SnapshotState } | undefined;
  let stabilityBaseline: { generation: number; snapshot: SnapshotState } | undefined;
  let stabilityRequiredGeneration: number | undefined;
  let nextObservationIdentity = 0;
  let hierarchyCaptures = 0;

  const prime = (generation: number, snapshot: SnapshotState): void => {
    primed = { generation, snapshot, capturedAt: options.dependencies.now() };
  };
  // A lookup with no wait left looks once, so a retained snapshot must show the current screen.
  const isCurrent = (capturedAt: number): boolean =>
    options.dependencies.now() - capturedAt < MAESTRO_RUNTIME_ADAPTER_POLICY.settleTimeoutMs;

  const captureFresh: MaestroSnapshotReader = async (context) => {
    hierarchyCaptures += 1;
    const data = await invokeMaestroPublicOperation(options, { kind: 'snapshot' });
    if (!data || !Array.isArray(data.nodes)) {
      throw new AppError('COMMAND_FAILED', 'Maestro snapshot did not return node data.');
    }
    const snapshot = data as SnapshotState;
    const clickability = options.readSnapshotClickabilityEvidence(data);
    if (clickability) attachSnapshotClickabilityEvidence(snapshot, clickability);
    cached = { generation: context.generation, snapshot, capturedAt: options.dependencies.now() };
    return snapshot;
  };

  const capture: MaestroSnapshotReader = async (context) => {
    if (primed?.generation === context.generation && isCurrent(primed.capturedAt)) {
      cached = primed;
      primed = undefined;
      return cached.snapshot;
    }
    primed = undefined;
    return await captureFresh(context);
  };

  return {
    capture,
    bindObservation: (observation) => {
      if (cached?.generation !== observation.generation) return observation;
      const identity =
        `maestro-observation-${++nextObservationIdentity}` as MaestroObservationIdentity;
      cached.observationIdentity = identity;
      return { ...observation, identity };
    },
    reuseObservation: (context) => {
      if (context.cachedObservation?.generation !== context.generation) return undefined;
      if (context.cachedObservation.identity === undefined) return undefined;
      if (cached?.generation !== context.generation) return undefined;
      if (context.cachedObservation.identity !== cached.observationIdentity) return undefined;
      if (!isCurrent(cached.capturedAt)) return undefined;
      return cached.snapshot;
    },
    readMetrics: () => ({ hierarchyCaptures }),
    invalidate: (generation) => {
      invalidatedBaseline =
        cached?.generation === generation - 1
          ? { generation, snapshot: cached.snapshot }
          : undefined;
      cached = undefined;
      primed = undefined;
    },
    requireStability: (generation) => {
      stabilityRequiredGeneration = generation;
      stabilityBaseline =
        invalidatedBaseline?.generation === generation ? invalidatedBaseline : undefined;
      invalidatedBaseline = undefined;
      primed = undefined;
    },
    consumeStabilityFromVisualWait: (context) => {
      if (stabilityRequiredGeneration === undefined) return;
      if (stabilityRequiredGeneration !== context.generation) {
        throw new AppError(
          'COMMAND_FAILED',
          `Maestro stability generation ${stabilityRequiredGeneration} does not match ${context.generation}.`,
        );
      }
      stabilityRequiredGeneration = undefined;
      stabilityBaseline = undefined;
      invalidatedBaseline = undefined;
      primed = undefined;
    },
    prime,
    settlePending: async (context) => {
      if (stabilityRequiredGeneration === undefined) return undefined;
      if (stabilityRequiredGeneration !== context.generation) {
        throw new AppError(
          'COMMAND_FAILED',
          `Maestro stability generation ${stabilityRequiredGeneration} does not match ${context.generation}.`,
        );
      }
      const initialSnapshot =
        cached?.generation === context.generation ? cached.snapshot : stabilityBaseline?.snapshot;
      const stable = await waitForTypedSnapshotStability({
        timeoutMs: MAESTRO_RUNTIME_ADAPTER_POLICY.settleTimeoutMs,
        context,
        snapshot: captureFresh,
        dependencies: options.dependencies,
        ...(initialSnapshot ? { initialSnapshot } : {}),
      });
      stabilityRequiredGeneration = undefined;
      stabilityBaseline = undefined;
      prime(context.generation, stable.snapshot);
      return stable;
    },
  };
}
