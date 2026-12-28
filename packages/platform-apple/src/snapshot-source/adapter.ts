import { AppError } from '@agent-device/kernel/errors';
import {
  createSnapshotBridgeSource,
  SNAPSHOT_BRIDGE_PRODUCER,
  type SnapshotBridgeSource,
} from './bridge-source.ts';
import { SnapshotBridgeManager } from './lifecycle.ts';
import { resolveSnapshotSourceLimits } from './limits.ts';
import {
  createSnapshotSourceDeadline,
  remainingSnapshotSourceMs,
  waitForSnapshotSourceDelay,
  type SnapshotSourceDeadline,
} from './deadline.ts';
import { createSnapshotBridgePreparation } from './preparation.ts';
import { asSnapshotSourceError, snapshotSourceError } from './errors.ts';
import { SnapshotSourceError } from '@agent-device/capture-kit/snapshot-source-channel';
import type { SnapshotBridgeForegroundOwner } from './protocol.ts';
import type { SnapshotSourceHost, SnapshotSourceLimits, SnapshotSourceTarget } from './types.ts';

export type SimulatorSnapshotSourceOptions = Readonly<{
  host: SnapshotSourceHost;
  limits?: Partial<SnapshotSourceLimits>;
  nativeAx?: boolean;
  sourceRoot?: string;
  cacheRoot?: string;
}>;

/** One foreground-owner read on a local Simulator. */
export type SimulatorForegroundOwnerRequest = Readonly<{
  simulator: SnapshotSourceTarget['simulator'];
  runtime: string;
  signal?: AbortSignal;
}>;

type HitRequest = SimulatorForegroundOwnerRequest &
  Readonly<{ pid: number; point: Readonly<{ x: number; y: number }> }>;

export type SimulatorBridgeSnapshotSource = SnapshotBridgeSource<SnapshotSourceTarget> &
  Readonly<{
    matchesProcess(target: SnapshotSourceTarget, signal: AbortSignal): Promise<boolean | undefined>;
    prepare(request: SimulatorForegroundOwnerRequest): Promise<void>;
    hitTest(request: HitRequest): Promise<import('../native-ax/hit-test.ts').NativeAxHit | null>;
    /** Names the primary foreground owner; throws its typed `SnapshotSourceError` on failure. */
    readForegroundOwner(
      request: SimulatorForegroundOwnerRequest,
    ): Promise<SnapshotBridgeForegroundOwner>;
  }>;

/** A foreground-owner read's whole budget, including a cold bridge build and start. */
const FOREGROUND_OWNER_READ_BUDGET_MS = 20_000;
const PREPARATION_POLL_MS = 250;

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
    nativeAx: options.nativeAx,
    sourceRoot: options.sourceRoot,
    cacheRoot: options.cacheRoot,
  });
  const limits = resolveSnapshotSourceLimits(options.limits);
  let closed = false;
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
        return async (read) => {
          // A new WebContent process can reject AX reads until it is ready. Reacquire
          // from the owner under the original deadline, never reuse the old page reference.
          for (let attempt = 0; ; attempt++) {
            try {
              return await manager.request({ ...read, target, bridge, readinessDeadline });
            } catch (error) {
              if (
                !options.nativeAx ||
                !(error instanceof SnapshotSourceError) ||
                error.failureCode !== 'web-content-pending' ||
                attempt >= 6
              )
                throw error;
              await waitForSnapshotSourceDelay(deadline, 250, 'web-content-deadline');
            }
          }
        };
      },
      close: async () => {
        closed = true;
        // A bridge build that outlives this source answers to nobody: no request is waiting on it
        // and its cache write would land after the source is gone (#2491).
        await Promise.all([preparation.close(), manager.close()]);
      },
    },
  });
  return Object.freeze({
    ...source,
    matchesProcess: async (target, signal) => {
      if (!options.nativeAx || closed) return undefined;
      const deadline = createSnapshotSourceDeadline(3000, signal);
      const bridge = await readyBridgeWithin(target.runtime, deadline);
      return manager.matchesProcess(
        { simulator: target.simulator, bridge, limits, deadline },
        target,
      );
    },
    prepare: async (request) => {
      const deadline = createSnapshotSourceDeadline(
        FOREGROUND_OWNER_READ_BUDGET_MS,
        request.signal,
      );
      const bridge = await readyBridgeWithin(request.runtime, deadline);
      await manager.prepare({ simulator: request.simulator, bridge, limits, deadline });
    },
    hitTest: async (request: HitRequest) => {
      if (!options.nativeAx) throw snapshotSourceError('unsupported', 'native-ax-required');
      const deadline = createSnapshotSourceDeadline(limits.maxDurationMs, request.signal);
      const bridge = await readyBridgeWithin(request.runtime, deadline);
      return await manager.hitTest(
        { simulator: request.simulator, bridge, limits, deadline, readinessDeadline: deadline },
        request.pid,
        request.point,
      );
    },
    readForegroundOwner: async (request: SimulatorForegroundOwnerRequest) => {
      try {
        // No other reader can stand in for this one, so it waits for a cold bridge to be built and
        // started instead of giving up after the capture path's short readiness window.
        const deadline = createSnapshotSourceDeadline(
          FOREGROUND_OWNER_READ_BUDGET_MS,
          request.signal,
        );
        const bridge = await readyBridgeWithin(request.runtime, deadline);
        return await manager.readForegroundOwner({
          simulator: request.simulator,
          bridge,
          limits,
          deadline,
          readinessDeadline: deadline,
        });
      } catch (error) {
        throw asSnapshotSourceError(error);
      }
    },
  });

  /** The bridge binary, waiting out a build that runs longer than one preparation wait. */
  async function readyBridgeWithin(runtime: string, deadline: SnapshotSourceDeadline) {
    for (;;) {
      if (closed) throw snapshotSourceError('unsupported', 'source-closed');
      try {
        return await preparation.readyBinary(runtime, deadline, 'bridge-preparation-deadline');
      } catch (error) {
        if (!(error instanceof SnapshotSourceError) || error.failureKind !== 'preparing')
          throw error;
        await waitForSnapshotSourceDelay(
          deadline,
          PREPARATION_POLL_MS,
          'bridge-preparation-deadline',
        );
      }
    }
  }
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
