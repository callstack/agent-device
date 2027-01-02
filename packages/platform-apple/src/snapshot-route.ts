import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  createSnapshotRouter,
  type SnapshotRouter,
} from '@agent-device/capture-kit/snapshot-router';
import type { SystemSurfaceForegroundProbe } from '@agent-device/capture-kit/snapshot-source-channel';
import {
  createSimulatorSnapshotSource,
  type SimulatorSnapshotSource,
} from './snapshot-source-facade.ts';
import {
  createLaunchObservationProbe,
  hasSimulatorBridge,
  type LaunchObservationPort,
} from './snapshot-observability.ts';
import {
  createSimulatorSnapshotTargetResolver,
  isSimulatorTargetDiscoveryPending,
  isSimulatorTargetLaunching,
  type SimulatorSnapshotTarget,
  type SimulatorSnapshotTargetResolver,
} from './snapshot-target.ts';
import { isNativeOnlyBridgeRequest, isNativeOnlyIosSimulator } from './simulator-native-only.ts';
import { createSystemSurfaceForegroundProbe } from './system-surface-foreground.ts';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
  SnapshotRuntimeAcquiredResult,
} from '@agent-device/contracts/snapshot-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';

export type AppleSnapshotRoute = LaunchObservationPort &
  Omit<SnapshotRouter, 'isBridgeDisabled'> &
  Readonly<{
    takeLaunchBaseline?(
      device: DeviceInfo,
      app: string,
      signal: AbortSignal,
    ): Promise<SnapshotRuntimeAcquiredResult | undefined>;
    prepareNativeReader?(device: DeviceInfo, signal: AbortSignal): Promise<void>;
    hitTest?: SimulatorSnapshotSource['hitTest'];
    /**
     * Captures a named app or discovers it from the foreground PID on attach.
     * Requires proof of screen ownership without activating the app or using a fallback.
     */
    captureForegroundOwner(
      device: DeviceInfo,
      input: CaptureSnapshotInput,
      signal: AbortSignal,
    ): Promise<SnapshotResult>;
  }>;

const BRIDGE_PREPARATION_POLL_MS = 250;

/**
 * Reads through the bridge. A daemon with no XCTest fallback joins a bridge build that is still
 * running, because no other source can serve the capture meanwhile. The preparation's own deadline
 * or the request signal ends the wait.
 */
async function acquirePreparedBridge(
  bridge: SimulatorSnapshotSource,
  clock: PlatformRuntimeHost['clock'],
  request: Parameters<SimulatorSnapshotSource['acquire']>[0],
): ReturnType<SimulatorSnapshotSource['acquire']> {
  const signal = request.signal ?? new AbortController().signal;
  for (;;) {
    const outcome = await bridge.acquire(request);
    const preparing = outcome.stage === 'failed' && outcome.failure.kind === 'preparing';
    if (!preparing || !isNativeOnlyBridgeRequest()) return outcome;
    await clock.sleep(BRIDGE_PREPARATION_POLL_MS, signal);
    signal.throwIfAborted();
  }
}

/**
 * The local iOS Simulator's snapshot channel, bound to the snapshot router: the guest bridge process
 * the host starts. Its resolver verifies a cached target's process identity on every resolution, so
 * a disabled circuit costs no rediscovery; stale-target evidence still forces one.
 *
 * A target discovery still in flight is not a failure while no runner is live: the XCTest fallback
 * would first wait for a runner start, and #2198 keeps observation off that wait, so the capture
 * joins the single-flight discovery. A runner that is already live answers at once, so there the
 * fallback remains the cheaper route (#2331).
 */
export function createAppleSnapshotRoute(
  host: PlatformRuntimeHost,
  options: Readonly<{
    source?: SimulatorSnapshotSource;
    targets?: SimulatorSnapshotTargetResolver;
    systemSurfaceForeground?: SystemSurfaceForegroundProbe;
  }> = {},
): AppleSnapshotRoute {
  const bridge = options.source ?? createSimulatorSnapshotSource(host.hostEnvironment);
  const source: SimulatorSnapshotSource = {
    ...bridge,
    acquire: async (request) => await acquirePreparedBridge(bridge, host.clock, request),
  };
  const targets = options.targets ?? createSimulatorSnapshotTargetResolver();
  const router = createSnapshotRouter<SimulatorSnapshotTarget>(
    async (result, captureOptions) =>
      await host.snapshot.presentIosAcquisition(result, captureOptions),
    {
      source,
      servesDevice: hasSimulatorBridge,
      resolveTarget: targets.resolveTarget,
      refreshTarget: targets.refreshTarget,
      resolutionVerifiesIdentity: true,
      awaitsDiscovery: async (error, device, execution) =>
        isSimulatorTargetDiscoveryPending(error) &&
        !(await host.appleApplications.hasLiveRunnerSession(device, execution)),
      hasFallbackSource: (device) => !isNativeOnlyIosSimulator(device),
      isLaunching: (target) => isSimulatorTargetLaunching(target, host.clock.now()),
      observeOnlySupported: true,
      circuit: { scope: 'route' },
    },
    options.systemSurfaceForeground ?? createSystemSurfaceForegroundProbe(),
  );
  // One short-lived launch observation per route. A regular depth limit affects presentation
  // only. Reproject the complete acquisition for comparison, never for target resolution.
  let launch:
    | { target: SimulatorSnapshotTarget; result: SnapshotRuntimeAcquiredResult; at: number }
    | undefined;
  let expiry: NodeJS.Timeout | undefined;
  const clearLaunch = () => {
    clearTimeout(expiry);
    launch = undefined;
  };
  const maxAgeMs = 500;
  const observation = createLaunchObservationProbe({
    onAcquired(device, target, result) {
      if (
        !isNativeOnlyIosSimulator(device) ||
        result.acquisition.truncated !== false ||
        result.acquisition.intent !== 'full' ||
        result.acquisition.lineage.generation !== target.generation
      )
        return;
      clearLaunch();
      launch = { target, result, at: performance.now() };
      expiry = setTimeout(clearLaunch, maxAgeMs).unref();
    },
    source,
    resolveTarget: targets.resolveTarget,
    clock: host.clock,
    isBridgeDisabled: router.isBridgeDisabled,
  });
  return Object.freeze({
    awaitObservable: async (device, app, signal) => {
      clearLaunch();
      return observation.awaitObservable(device, app, signal);
    },
    takeLaunchBaseline: async (device, app, signal) => {
      const sample = launch;
      if (!sample || sample.target.simulator.udid !== device.id || !hasSimulatorBridge(device))
        return;
      const current = await targets.resolveTarget(device, app, signal).catch(() => {
        signal.throwIfAborted();
        return undefined;
      });
      // This observation is only the earlier half of a comparison. The live half
      // still goes through the router, including its system-surface probe.
      if (
        launch !== sample ||
        current !== sample.target ||
        router.isBridgeDisabled(current) ||
        performance.now() - sample.at >= maxAgeMs
      )
        return;
      clearLaunch();
      return sample.result;
    },
    capture: router.capture,
    hitTest: source.hitTest,
    prepareNativeReader: async (device, signal) => {
      if (!source.prepare || !isNativeOnlyIosSimulator(device)) return;
      const { simulatorAddressFor } = await import('./core/simctl.ts');
      await source.prepare({
        simulator: simulatorAddressFor(device),
        runtime: await targets.readRuntime(device, signal),
        signal,
      });
    },
    captureForegroundOwner: async (device, input, signal) => {
      // Loaded only by the attach path, so ordinary snapshot routing evaluates none of it.
      const { captureForegroundOwner } = await import('./snapshot-foreground-owner.ts');
      return await captureForegroundOwner(
        { readOwner: source.readForegroundOwner, targets, clock: host.clock, router },
        device,
        input,
        signal,
      );
    },
    shutdown: async () => {
      clearLaunch();
      await router.shutdown();
    },
  });
}
