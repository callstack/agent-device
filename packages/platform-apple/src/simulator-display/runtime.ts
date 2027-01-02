import { hasScopedAppleRunnerProvider } from '@agent-device/apple-runner';
import type { ScreenshotRuntimeOperations } from '@agent-device/contracts/screenshot-runtime';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { isHandheldAppleSimulator, type DeviceInfo } from '@agent-device/kernel/device';
import { createRequestCanceledError } from '@agent-device/kernel/errors';
import { createScopedProvider } from '@agent-device/kernel/scoped-provider';
import { observeSimulatorBootTimeMs } from '../simulator-boot.ts';
import { simulatorAddressFor, type SimulatorAddress } from '../core/simctl.ts';
import { hasScopedAppleToolProvider } from '../core/tool-provider.ts';
import { createDetachedAttempts, waitForDetachedAttempt } from '../detached-attempt.ts';
import {
  DisplayMiss,
  startDisplayReader,
  type DisplayFrame,
  type DisplayReader,
} from './reader.ts';
import {
  buildDisplayReader,
  selectedDisplayToolchain,
  verifyDisplayToolchain,
  type DisplayToolchain,
} from './build.ts';

const RETRY_AFTER_MS = 60_000;
const cancelled = () => createRequestCanceledError({ phase: 'simulator-display' });

function eligible(device: DeviceInfo) {
  return (
    device.platform === 'apple' &&
    isHandheldAppleSimulator(device) &&
    !hasScopedAppleToolProvider() &&
    !hasScopedAppleRunnerProvider() &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(device.id)
  );
}

type ReadDisplay = (
  device: DeviceInfo,
  density: number,
  signal?: AbortSignal,
) => Promise<DisplayFrame | undefined>;

export const simulatorDisplay = createScopedProvider<ReadDisplay | undefined>(undefined);

type DisplayState =
  | Readonly<{ kind: 'idle' }>
  | Readonly<{ kind: 'running'; reader: DisplayReader }>
  | Readonly<{ kind: 'cooling-down'; until: number }>
  | Readonly<{ kind: 'unsupported'; since: number; probeAt: number }>;

const IDLE: DisplayState = { kind: 'idle' };

export function createSimulatorDisplayRuntime() {
  const displays = new Map<string, DisplayState>();
  const binaries = new Map<string, string>();
  const building = new Set<Promise<string>>();
  const attempts = createDetachedAttempts<string>({
    waitMs: 2_000,
    waitGrant: 'first-caller',
    retryAfterMs: RETRY_AFTER_MS,
  });
  let closed = false;

  const start = (selection: DisplayToolchain) => (signal: AbortSignal) => {
    const work = buildDisplayReader(selection, signal).then((binary) => {
      verifyDisplayToolchain(selection);
      if (!closed) binaries.set(selection.key, binary);
      return binary;
    });
    building.add(work);
    void work.finally(() => building.delete(work)).catch(() => {});
    return work;
  };

  const markRunning = (key: string, reader: DisplayReader) => {
    const running: DisplayState = { kind: 'running', reader };
    displays.set(key, running);
    void reader.stopped.then(() => {
      if (displays.get(key) === running) displays.set(key, IDLE);
    });
  };
  const coolDown = (key: string) =>
    displays.set(key, { kind: 'cooling-down', until: Date.now() + RETRY_AFTER_MS });
  const markUnsupported = (key: string) => {
    const since = Date.now();
    displays.set(key, { kind: 'unsupported', since, probeAt: since });
  };

  const leaveUnsupportedAfterReboot = async (
    device: DeviceInfo,
    key: string,
    state: Extract<DisplayState, { kind: 'unsupported' }>,
    signal?: AbortSignal,
  ) => {
    if (state.probeAt > Date.now()) throw new DisplayMiss('unsupported-layout');
    displays.set(key, { ...state, probeAt: Date.now() + RETRY_AFTER_MS });
    const boot = await observeSimulatorBootTimeMs(device);
    if (closed || signal?.aborted) throw cancelled();
    if (!boot.observed || boot.bootedAtMs <= state.since)
      throw new DisplayMiss('unsupported-layout');
    displays.set(key, IDLE);
  };

  const acquire = async (
    selection: DisplayToolchain,
    device: DeviceInfo,
    address: SimulatorAddress,
    key: string,
    signal?: AbortSignal,
  ) => {
    const state = displays.get(key) ?? IDLE;
    if (state.kind === 'running') return state.reader;
    if (state.kind === 'cooling-down' && state.until > Date.now())
      throw new DisplayMiss('cooldown');
    if (state.kind === 'unsupported') await leaveUnsupportedAfterReboot(device, key, state, signal);
    const binary =
      binaries.get(selection.key) ??
      (await attempts.value(selection.key, {
        start: start(selection),
        wait: (waitMs, stop) => waitForDetachedAttempt({ waitMs, stop, signal, cancelled }),
        pending: () => new DisplayMiss('preparing'),
      }));
    if (closed || signal?.aborted) throw cancelled();
    let reader: DisplayReader;
    try {
      reader = startDisplayReader(binary, selection.developerDir, address);
    } catch (error) {
      binaries.delete(selection.key);
      coolDown(key);
      throw error;
    }
    markRunning(key, reader);
    return reader;
  };

  const recordReaderFailure = (key: string, toolchainKey: string, error: unknown) => {
    const reason = error instanceof DisplayMiss ? error.reason : 'unavailable';
    if (reason === 'stale-display') return;
    if (reason === 'unsupported-layout') return markUnsupported(key);
    if (reason === 'spawn-failed') binaries.delete(toolchainKey);
    coolDown(key);
  };

  const capture = async (device: DeviceInfo, density: number, signal?: AbortSignal) => {
    const selection = selectedDisplayToolchain();
    const address = simulatorAddressFor(device);
    const key = JSON.stringify([selection.key, address]);
    const reader = await acquire(selection, device, address, key, signal);
    try {
      return await reader.read(density, signal);
    } catch (error) {
      await reader.close();
      if (closed || signal?.aborted) throw cancelled();
      recordReaderFailure(key, selection.key, error);
      throw error;
    }
  };

  const read: ReadDisplay = async (device, density, signal) => {
    if (closed || signal?.aborted) throw cancelled();
    try {
      if (!eligible(device) || ![1, 2, 3].includes(density)) return undefined;
      return await capture(device, density, signal);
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
        const selection = selectedDisplayToolchain();
        if (!binaries.has(selection.key)) attempts.prewarm(selection.key, start(selection));
      } catch {
        // A missing or unreadable Xcode cannot invalidate an already completed open.
      }
    },
    async close() {
      closed = true;
      attempts.close();
      await Promise.allSettled([
        ...building,
        ...Array.from(displays.values(), (state) =>
          state.kind === 'running' ? state.reader.close() : undefined,
        ),
      ]);
      binaries.clear();
      displays.clear();
    },
  };
}
