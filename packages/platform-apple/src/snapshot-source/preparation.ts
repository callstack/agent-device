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

type PreparedSnapshotBridge = SnapshotSourceBridgeBinary & {
  assertCurrent(deadline: SnapshotSourceDeadline): Promise<void>;
};

export type SnapshotBridgePreparation = Readonly<{
  readyBinary(
    deadline: SnapshotSourceDeadline,
    code: string,
    readinessDeadline?: SnapshotSourceDeadline,
  ): Promise<PreparedSnapshotBridge>;
  close(): Promise<void>;
}>;

export function createSnapshotBridgePreparation(
  deps: Readonly<{ host: SnapshotSourceHost; producer: string; now?: () => number }>,
): SnapshotBridgePreparation {
  const now = deps.now ?? Date.now;
  const running = new Set<Promise<PreparedSnapshotBridge>>();
  // Earlier requests can still be launching guests with their verified copy.
  const stagedDirectories = new Set<string>();
  let closed = false;
  let latestVerification = 0;
  let verified: { generation: string; binary: PreparedSnapshotBridge } | undefined;
  const attempts = createDetachedAttempts<PreparedSnapshotBridge>({
    waitMs: SNAPSHOT_BRIDGE_PREPARATION_WAIT_BUDGET_MS,
    waitGrant: 'first-caller',
    retryAfterMs: SNAPSHOT_BRIDGE_PREPARATION_RETRY_AFTER_MS,
    now,
  });

  async function verify(
    signal: AbortSignal,
    root: string,
    generation: string,
  ): Promise<PreparedSnapshotBridge> {
    const verification = ++latestVerification;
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
    const assertGeneration = async (checkDeadline: SnapshotSourceDeadline) => {
      if (
        (await readPackagedSnapshotBridgeGeneration(deps.host, root, checkDeadline)) !== generation
      ) {
        throw snapshotSourceError('preparing', 'packaged-bridge-changed');
      }
      assertOpen();
    };
    const assertLatest = () => {
      if (verification !== latestVerification) {
        throw snapshotSourceError('preparing', 'packaged-bridge-changed');
      }
    };
    const publish = (verifiedPath: SnapshotSourceBridgeBinary): PreparedSnapshotBridge => {
      assertOpen();
      assertLatest();
      const binary: PreparedSnapshotBridge = {
        path: verifiedPath.path,
        binarySha256: verifiedPath.binarySha256,
        assertCurrent: async (checkDeadline) => {
          await assertGeneration(checkDeadline);
          if (!deps.host.exists(verifiedPath.path)) {
            throw snapshotSourceError('preparing', 'packaged-bridge-changed');
          }
        },
      };
      deps.host.emitDiagnostic({
        phase: 'ios.snapshot-source.binary',
        data: { origin: 'package' },
      });
      verified = { generation, binary };
      return binary;
    };
    await assertGeneration(deadline);
    assertLatest();
    const cached = verified?.binary;
    if (cached?.binarySha256 === artifact.binarySha256 && deps.host.exists(cached.path)) {
      return publish(cached);
    }
    return await stageVerifiedBridge(artifact, deadline, async (binary) => {
      await assertGeneration(deadline);
      return publish(binary);
    });
  }

  async function stageVerifiedBridge(
    artifact: Readonly<{ bytes: Uint8Array; binarySha256: string }>,
    deadline: SnapshotSourceDeadline,
    publish: (binary: SnapshotSourceBridgeBinary) => Promise<PreparedSnapshotBridge>,
  ): Promise<PreparedSnapshotBridge> {
    const { directory, ...binary } = await deps.host
      .stageBridge(artifact.bytes, artifact.binarySha256)
      .catch((error: unknown) => {
        throw snapshotSourceError('unsupported', 'packaged-bridge-stage-failed', {}, error);
      });
    stagedDirectories.add(directory);
    try {
      remainingSnapshotSourceMs(deadline, 'packaged-bridge-deadline');
      return await publish(binary);
    } catch (error) {
      try {
        await deps.host.remove(directory);
        stagedDirectories.delete(directory);
      } catch (cleanupError) {
        deps.host.emitDiagnostic({
          level: 'warn',
          phase: 'ios.snapshot-source.stage-cleanup-failed',
          data: { error: String(cleanupError) },
        });
      }
      throw error;
    }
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
      if (verified?.generation === generation && deps.host.exists(verified.binary.path)) {
        return verified.binary;
      }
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
