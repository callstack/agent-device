import { PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS, readPackagedSnapshotBridge } from './prebuilt.ts';
import { createDetachedAttempts } from '../detached-attempt.ts';
import {
  createSnapshotSourceDeadline,
  remainingSnapshotSourceMs,
  waitForSnapshotSourceDelay,
  type SnapshotSourceDeadline,
} from './deadline.ts';
import { snapshotSourceError } from './errors.ts';
import type { SnapshotSourceBridgeBinary, SnapshotSourceHost } from './types.ts';

const SNAPSHOT_BRIDGE_PREPARATION_WAIT_BUDGET_MS = 2_000;
export const SNAPSHOT_BRIDGE_PREPARATION_RETRY_AFTER_MS = 60_000;

export type SnapshotBridgePreparation = Readonly<{
  readyBinary(
    deadline: SnapshotSourceDeadline,
    code: string,
    readinessDeadline?: SnapshotSourceDeadline,
  ): Promise<SnapshotSourceBridgeBinary>;
  close(): Promise<void>;
}>;

export function createSnapshotBridgePreparation(
  deps: Readonly<{ host: SnapshotSourceHost; producer: string; now?: () => number }>,
): SnapshotBridgePreparation {
  const now = deps.now ?? Date.now;
  const running = new Set<Promise<SnapshotSourceBridgeBinary>>();
  let verified: SnapshotSourceBridgeBinary | undefined;
  const attempts = createDetachedAttempts<SnapshotSourceBridgeBinary>({
    waitMs: SNAPSHOT_BRIDGE_PREPARATION_WAIT_BUDGET_MS,
    waitGrant: 'first-caller',
    retryAfterMs: SNAPSHOT_BRIDGE_PREPARATION_RETRY_AFTER_MS,
    now,
  });

  async function verify(signal: AbortSignal): Promise<SnapshotSourceBridgeBinary> {
    const deadline = createSnapshotSourceDeadline(PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS, signal, now);
    const binary = await deps.host.withDiagnosticTimer(
      'ios.snapshot-source.prepare',
      () =>
        readPackagedSnapshotBridge({
          host: deps.host,
          projectRoot: deps.host.projectRoot(),
          deadline,
        }),
      { producer: deps.producer },
    );
    remainingSnapshotSourceMs(deadline, 'packaged-bridge-deadline');
    deps.host.emitDiagnostic({ phase: 'ios.snapshot-source.binary', data: { origin: 'package' } });
    verified = binary;
    return binary;
  }

  return {
    readyBinary: async (deadline, code, readinessDeadline = deadline) => {
      if (verified) return verified;
      return await attempts.value('package', {
        start: (signal) => {
          const work = verify(signal);
          running.add(work);
          void work.finally(() => running.delete(work)).catch(() => {});
          return work;
        },
        wait: (waitMs, stop) => waitForSnapshotSourceDelay(readinessDeadline, waitMs, code, stop),
        pending: () => snapshotSourceError('preparing', 'bridge-preparation-pending'),
      });
    },
    close: async () => {
      verified = undefined;
      attempts.close();
      await Promise.allSettled(running);
    },
  };
}
