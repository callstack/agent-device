import { AppError } from '@agent-device/kernel/errors';
import {
  createSnapshotBridgeSource,
  SNAPSHOT_BRIDGE_PRODUCER,
  type SnapshotBridgeSource,
} from './bridge-source.ts';
import { SnapshotBridgeManager } from './lifecycle.ts';
import { resolveSnapshotSourceLimits } from './limits.ts';
import { createSnapshotSourceDeadline, remainingSnapshotSourceMs } from './deadline.ts';
import { createSnapshotBridgePreparation } from './preparation.ts';
import { asSnapshotSourceError } from './errors.ts';
import type { SnapshotBridgeForegroundOwner } from './protocol.ts';
import type { SnapshotSourceHost, SnapshotSourceLimits, SnapshotSourceTarget } from './types.ts';

export type SimulatorSnapshotSourceOptions = Readonly<{
  host: SnapshotSourceHost;
  limits?: Partial<SnapshotSourceLimits>;
  sourceRoot?: string;
  cacheRoot?: string;
}>;

/** One foreground-owner read on a local Simulator. */
export type SimulatorForegroundOwnerRequest = Readonly<{
  simulator: SnapshotSourceTarget['simulator'];
  runtime: string;
  signal?: AbortSignal;
}>;

export type SimulatorBridgeSnapshotSource = SnapshotBridgeSource<SnapshotSourceTarget> &
  Readonly<{
    /** Names the primary foreground owner; throws its typed `SnapshotSourceError` on failure. */
    readForegroundOwner(
      request: SimulatorForegroundOwnerRequest,
    ): Promise<SnapshotBridgeForegroundOwner>;
  }>;

/** A foreground-owner read's whole budget, including a cold bridge build and start. */
const FOREGROUND_OWNER_READ_BUDGET_MS = 20_000;

/** The bridge read on a local Simulator, through a guest bridge process the host starts and owns. */
export function createSimulatorSnapshotSource(
  options: SimulatorSnapshotSourceOptions,
): SimulatorBridgeSnapshotSource {
  const host = options.host;
  const manager = new SnapshotBridgeManager(host);
  // Preparation is daemon-scoped work: it reads the toolchain identity, fingerprints the bridge
  // source and may compile it. It runs detached so no capture's deadline pays for it (#2491).
  const preparation = createSnapshotBridgePreparation({
    host,
    limits: resolveSnapshotSourceLimits(options.limits),
    producer: SNAPSHOT_BRIDGE_PRODUCER,
    sourceRoot: options.sourceRoot,
    cacheRoot: options.cacheRoot,
  });
  const limits = resolveSnapshotSourceLimits(options.limits);
  const source = createSnapshotBridgeSource<SnapshotSourceTarget>({
    diagnostics: host,
    ...(options.limits ? { limits: options.limits } : {}),
    transport: {
      name: 'guest-process',
      validateTarget,
      prepare: async (target, deadline) => {
        const readinessDeadline = createSnapshotSourceDeadline(
          Math.min(2000, remainingSnapshotSourceMs(deadline, 'bridge-readiness-deadline')),
          deadline.signal,
        );
        const bridge = await preparation.readyBinary(
          target.runtime,
          deadline,
          'bridge-preparation-deadline',
          readinessDeadline,
        );
        return async (read) =>
          await manager.request({ ...read, target, bridge, readinessDeadline });
      },
      close: async () => {
        // A bridge build that outlives this source answers to nobody: no request is waiting on it
        // and its cache write would land after the source is gone (#2491).
        await Promise.all([preparation.close(), manager.close()]);
      },
    },
  });
  return Object.freeze({
    ...source,
    readForegroundOwner: async (request: SimulatorForegroundOwnerRequest) => {
      // No other reader can stand in for this one, so it waits for a cold bridge to be built and
      // started instead of giving up after the capture path's short readiness window.
      const deadline = createSnapshotSourceDeadline(
        FOREGROUND_OWNER_READ_BUDGET_MS,
        request.signal,
      );
      const readinessDeadline = deadline;
      try {
        const bridge = await preparation.readyBinary(
          request.runtime,
          deadline,
          'bridge-preparation-deadline',
          readinessDeadline,
        );
        return await manager.readForegroundOwner({
          simulator: request.simulator,
          bridge,
          limits,
          deadline,
          readinessDeadline,
        });
      } catch (error) {
        throw asSnapshotSourceError(error);
      }
    },
  });
}

function validateTarget(target: SnapshotSourceTarget): void {
  if (
    !target.simulator.udid.trim() ||
    !target.runtime.trim() ||
    !target.generation.trim() ||
    !Number.isSafeInteger(target.pid) ||
    target.pid <= 0
  ) {
    throw new AppError('INVALID_ARGS', 'Simulator snapshot source target identity is incomplete');
  }
}
