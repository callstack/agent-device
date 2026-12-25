import {
  hasScopedAppleRunnerProvider,
  resolveSelectedDeveloperDir,
} from '@agent-device/apple-runner';
import type { ScreenshotRuntimeOperations } from '@agent-device/contracts/screenshot-runtime';
import { commandDeveloperDir } from '@agent-device/host-kit/command';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { isHandheldAppleSimulator, type DeviceInfo } from '@agent-device/kernel/device';
import { createRequestCanceledError } from '@agent-device/kernel/errors';
import { createScopedProvider } from '@agent-device/kernel/scoped-provider';
import { simulatorAddressFor } from '../core/simctl.ts';
import { hasScopedAppleToolProvider } from '../core/tool-provider.ts';
import { createDetachedAttempts, waitForDetachedAttempt } from '../detached-attempt.ts';
import {
  DisplayMiss,
  startDisplayReader,
  type DisplayFrame,
  type DisplayReader,
} from './reader.ts';
import { buildDisplayReader } from './build.ts';

const RETRY_AFTER_MS = 60_000;
const cancelled = () => createRequestCanceledError({ phase: 'simulator-display' });

function eligible(device: DeviceInfo) {
  return (
    device.platform === 'apple' &&
    isHandheldAppleSimulator(device) &&
    !hasScopedAppleToolProvider() &&
    !hasScopedAppleRunnerProvider() &&
    !simulatorAddressFor(device).simulatorSetPath &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(device.id)
  );
}

type ReadDisplay = (
  device: DeviceInfo,
  density: number,
  signal?: AbortSignal,
) => Promise<DisplayFrame | undefined>;

export const simulatorDisplay = createScopedProvider<ReadDisplay | undefined>(undefined);

export function createSimulatorDisplayRuntime() {
  const readers = new Map<string, DisplayReader>();
  const retryAt = new Map<string, number>();
  const binaries = new Map<string, string>();
  const building = new Set<Promise<string>>();
  const attempts = createDetachedAttempts<string>({
    waitMs: 2_000,
    waitGrant: 'first-caller',
    retryAfterMs: RETRY_AFTER_MS,
  });
  let closed = false;

  const start = (dir: string) => (signal: AbortSignal) => {
    const work = buildDisplayReader(dir, signal).then((binary) => {
      if (!closed) binaries.set(dir, binary);
      return binary;
    });
    building.add(work);
    void work.finally(() => building.delete(work)).catch(() => {});
    return work;
  };

  const acquire = async (dir: string, udid: string, key: string, signal?: AbortSignal) => {
    const previous = readers.get(key);
    if (previous) return previous;
    if ((retryAt.get(key) ?? 0) > Date.now()) throw new DisplayMiss('cooldown');
    retryAt.delete(key);
    const binary =
      binaries.get(dir) ??
      (await attempts.value(dir, {
        start: start(dir),
        wait: (waitMs, stop) => waitForDetachedAttempt({ waitMs, stop, signal, cancelled }),
        pending: () => new DisplayMiss('preparing'),
      }));
    if (closed || signal?.aborted) throw cancelled();
    let reader: DisplayReader;
    try {
      reader = startDisplayReader(binary, dir, udid);
    } catch (error) {
      binaries.delete(dir);
      retryAt.set(key, Date.now() + RETRY_AFTER_MS);
      throw error;
    }
    readers.set(key, reader);
    void reader.stopped.then(() => {
      if (readers.get(key) === reader) readers.delete(key);
    });
    return reader;
  };

  const capture = async (udid: string, density: number, signal?: AbortSignal) => {
    const dir = resolveSelectedDeveloperDir(commandDeveloperDir());
    const key = JSON.stringify([dir, udid]);
    const reader = await acquire(dir, udid, key, signal);
    try {
      return await reader.read(density, signal);
    } catch (error) {
      await reader.close();
      if (closed || signal?.aborted) throw cancelled();
      const reason = error instanceof DisplayMiss ? error.reason : 'unavailable';
      if (reason === 'pipe-closed') binaries.delete(dir);
      if (reason !== 'stale-display') retryAt.set(key, Date.now() + RETRY_AFTER_MS);
      throw error;
    }
  };

  const read: ReadDisplay = async (device, density, signal) => {
    if (closed || signal?.aborted) throw cancelled();
    try {
      if (!eligible(device) || ![1, 2, 3].includes(density)) return undefined;
      return await capture(device.id, density, signal);
    } catch (error) {
      if (closed || signal?.aborted) throw cancelled();
      emitDiagnostic({
        level: 'debug',
        phase: 'simulator_display_miss',
        data: {
          deviceId: device.id,
          reason: error instanceof DisplayMiss ? error.reason : 'unavailable',
        },
      });
      return undefined;
    }
  };

  return {
    bind(binding: ScreenshotRuntimeOperations): ScreenshotRuntimeOperations {
      return {
        captureScreenshot: (input) =>
          simulatorDisplay.run(read, () => binding.captureScreenshot(input)),
      };
    },
    prewarm(device: DeviceInfo) {
      try {
        if (closed || !eligible(device)) return;
        const dir = resolveSelectedDeveloperDir(commandDeveloperDir());
        if (!binaries.has(dir)) attempts.prewarm(dir, start(dir));
      } catch {
        // A missing or unreadable Xcode cannot invalidate an already completed open.
      }
    },
    async close() {
      closed = true;
      attempts.close();
      await Promise.allSettled([
        ...building,
        ...Array.from(readers.values(), (reader) => reader.close()),
      ]);
      binaries.clear();
      retryAt.clear();
    },
  };
}
