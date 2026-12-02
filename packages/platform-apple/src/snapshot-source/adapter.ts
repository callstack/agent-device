import { AppError } from '@agent-device/kernel/errors';
import {
  createSnapshotBridgeSource,
  SNAPSHOT_BRIDGE_PRODUCER,
  type SnapshotBridgeSource,
} from './bridge-source.ts';
import { SnapshotBridgeManager } from './lifecycle.ts';
import { createSnapshotSourceDeadline, remainingSnapshotSourceMs } from './deadline.ts';
import { createSnapshotBridgePreparation } from './preparation.ts';
import type { SnapshotSourceHost, SnapshotSourceLimits, SnapshotSourceTarget } from './types.ts';

export type SimulatorSnapshotSourceOptions = Readonly<{
  host: SnapshotSourceHost;
  limits?: Partial<SnapshotSourceLimits>;
}>;

export type SimulatorBridgeSnapshotSource = SnapshotBridgeSource<SnapshotSourceTarget>;

/** The bridge read on a local Simulator, through a guest bridge process the host starts and owns. */
export function createSimulatorSnapshotSource(
  options: SimulatorSnapshotSourceOptions,
): SimulatorBridgeSnapshotSource {
  const host = options.host;
  const manager = new SnapshotBridgeManager(host);
  const preparation = createSnapshotBridgePreparation({ host, producer: SNAPSHOT_BRIDGE_PRODUCER });
  return createSnapshotBridgeSource({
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
          deadline,
          'bridge-preparation-deadline',
          readinessDeadline,
        );
        return async (read) =>
          await manager.request({ ...read, target, bridge, readinessDeadline });
      },
      close: async () => {
        // Guest teardown can still need the staged executable. Remove it after the manager settles.
        try {
          await manager.close();
        } finally {
          await preparation.close();
        }
      },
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
