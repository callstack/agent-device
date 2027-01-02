/**
 * Lazy Simulator AX acquisition. The implementation is loaded on the first eligible local iOS
 * Simulator snapshot; importing this facet keeps the platform package's startup surface inert.
 */
export type {
  SnapshotSourceLimits,
  SnapshotSourceRequest,
  SnapshotSourceTarget,
} from './snapshot-source/types.ts';

import type { SnapshotSourceOutcome } from '@agent-device/capture-kit/snapshot-source-channel';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

import type { SnapshotSourceRequest } from './snapshot-source/types.ts';

export type SimulatorSnapshotSource = Readonly<{
  acquire(request: SnapshotSourceRequest): Promise<SnapshotSourceOutcome>;
  /**
   * Names the primary foreground owner; throws its typed `SnapshotSourceError` on failure. Only the
   * snapshot-first owner capture reads it, so a source without it makes that capture refuse.
   */
  readForegroundOwner?(
    request: import('./snapshot-source/adapter.ts').SimulatorForegroundOwnerRequest,
  ): Promise<import('./snapshot-source/protocol.ts').SnapshotBridgeForegroundOwner>;
  prepare?: import('./snapshot-source/adapter.ts').SimulatorBridgeSnapshotSource['prepare'];
  hitTest?: import('./snapshot-source/adapter.ts').SimulatorBridgeSnapshotSource['hitTest'];
  close(): Promise<void>;
}>;

export function createSimulatorSnapshotSource(host: HostEnvironment): SimulatorSnapshotSource {
  let implementation:
    | Promise<import('./snapshot-source/adapter.ts').SimulatorBridgeSnapshotSource>
    | undefined;
  let closed = false;
  const load = async () => {
    implementation ??= import('./snapshot-source/host.ts').then(({ createSnapshotSourceHost }) =>
      import('./snapshot-source/adapter.ts').then(({ createSimulatorSnapshotSource: create }) =>
        create({ host: createSnapshotSourceHost(host) }),
      ),
    );
    return await implementation;
  };
  return {
    acquire: async (request) => {
      if (closed) {
        return {
          stage: 'failed',
          failure: { kind: 'unsupported', code: 'source-closed' },
        };
      }
      return await (await load()).acquire(request);
    },
    prepare: async (request) => {
      if (!closed) await (await load()).prepare(request);
    },
    hitTest: async (request) => {
      if (closed || !implementation) {
        const { snapshotSourceError } = await import('./snapshot-source/errors.ts');
        throw closed
          ? snapshotSourceError('unsupported', 'source-closed')
          : snapshotSourceError('stale-target', 'hit-test-target-mismatch');
      }
      return (await implementation).hitTest(request);
    },
    readForegroundOwner: async (request) => {
      if (closed) {
        const { snapshotSourceError } = await import('./snapshot-source/errors.ts');
        throw snapshotSourceError('unsupported', 'source-closed');
      }
      return await (await load()).readForegroundOwner(request);
    },
    close: async () => {
      closed = true;
      if (implementation) await (await implementation).close();
    },
  };
}
