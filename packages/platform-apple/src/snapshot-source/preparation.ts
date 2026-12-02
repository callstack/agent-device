import {
  PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS,
  readPackagedSnapshotBridge,
  readPackagedSnapshotBridgeGeneration,
} from './prebuilt.ts';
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
  const stagedDirectories = new Set<string>();
  let closed = false;
  let verified: { generation: string; binary: SnapshotSourceBridgeBinary } | undefined;
  const attempts = createDetachedAttempts<SnapshotSourceBridgeBinary>({
    waitMs: SNAPSHOT_BRIDGE_PREPARATION_WAIT_BUDGET_MS,
    waitGrant: 'first-caller',
    retryAfterMs: SNAPSHOT_BRIDGE_PREPARATION_RETRY_AFTER_MS,
    now,
  });

  async function verify(
    signal: AbortSignal,
    root: string,
    generation: string,
  ): Promise<SnapshotSourceBridgeBinary> {
    const deadline = createSnapshotSourceDeadline(PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS, signal, now);
    const artifact = await deps.host.withDiagnosticTimer(
      'ios.snapshot-source.prepare',
      () =>
        readPackagedSnapshotBridge({
          host: deps.host,
          projectRoot: root,
          deadline,
        }),
      { producer: deps.producer },
    );
    if ((await readPackagedSnapshotBridgeGeneration(deps.host, root, deadline)) !== generation) {
      throw snapshotSourceError('preparing', 'packaged-bridge-changed');
    }
    const { directory, ...binary } = await deps.host
      .stageBridge(artifact.bytes, artifact.binarySha256)
      .catch((error: unknown) => {
        throw snapshotSourceError('unsupported', 'packaged-bridge-stage-failed', {}, error);
      });
    stagedDirectories.add(directory);
    remainingSnapshotSourceMs(deadline, 'packaged-bridge-deadline');
    deps.host.emitDiagnostic({ phase: 'ios.snapshot-source.binary', data: { origin: 'package' } });
    verified = { generation, binary };
    return binary;
  }

  function assertOpen(): void {
    if (closed) throw snapshotSourceError('unsupported', 'source-closed');
  }

  return {
    readyBinary: async (deadline, code, readinessDeadline = deadline) => {
      assertOpen();
      const root = deps.host.projectRoot();
      const generation = await readPackagedSnapshotBridgeGeneration(deps.host, root, deadline);
      assertOpen();
      if (verified?.generation === generation) return verified.binary;
      return await attempts.value(generation, {
        start: (signal) => {
          const work = verify(signal, root, generation);
          running.add(work);
          void work.finally(() => running.delete(work)).catch(() => {});
          return work;
        },
        wait: (waitMs, stop) => waitForSnapshotSourceDelay(readinessDeadline, waitMs, code, stop),
        pending: () => snapshotSourceError('preparing', 'bridge-preparation-pending'),
      });
    },
    close: async () => {
      closed = true;
      verified = undefined;
      attempts.close();
      await Promise.allSettled(running);
      await Promise.all([...stagedDirectories].map((directory) => deps.host.remove(directory)));
      stagedDirectories.clear();
    },
  };
}
