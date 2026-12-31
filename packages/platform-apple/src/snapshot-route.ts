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
  type SimulatorSnapshotTarget,
  type SimulatorSnapshotTargetResolver,
} from './snapshot-target.ts';
import {
  usesLocalNativeSimulatorBackend,
  isNativeOnlyIosSimulator,
} from './simulator-native-only.ts';
import { createSystemSurfaceForegroundProbe } from './system-surface-foreground.ts';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
  SnapshotRuntimeAcquiredResult,
} from '@agent-device/contracts/snapshot-runtime';
import { resolveDeviceAppleOs, type DeviceInfo } from '@agent-device/kernel/device';

export type AppleSnapshotRoute = LaunchObservationPort &
  Omit<SnapshotRouter, 'isBridgeDisabled'> &
  Readonly<{
    takeLaunchBaseline?(
      device: DeviceInfo,
      app: string,
      signal: AbortSignal,
    ): Promise<SnapshotRuntimeAcquiredResult | undefined>;
    prepareNativeReader?(device: DeviceInfo, signal: AbortSignal): Promise<void>;
    nativeHitTest?(
      device: DeviceInfo,
      pid: number,
      point: Readonly<{ x: number; y: number }>,
      signal: AbortSignal,
    ): Promise<import('./native-ax/hit-test.ts').NativeAxHit | null>;
    /**
     * Captures the app the bridge names as the screen's owner, under foreground-owner proof, and
     * reports it as `foregroundOwnerApp`. Never activates; anything unproven refuses.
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
    if (!preparing || !usesLocalNativeSimulatorBackend()) return outcome;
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
  const targets =
    options.targets ??
    createSimulatorSnapshotTargetResolver(source.matchesProcess, isNativeOnlyIosSimulator);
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
      observeOnlySupported: true,
      supportsCustomActions: isNativeOnlyIosSimulator,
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
    waitForFullScreen: (device) =>
      resolveDeviceAppleOs(device) === 'ios' && isNativeOnlyIosSimulator(device),
  });
  return Object.freeze({
    awaitObservable: async (device, app, signal) => {
      clearLaunch();
      return observation.awaitObservable(device, app, signal);
    },
    takeLaunchBaseline: async (device, app, signal) => {
      const sample = launch;
      clearLaunch();
      if (!sample || sample.target.simulator.udid !== device.id) return;
      const current = await targets.resolveTarget(device, app, signal);
      if (current === sample.target && performance.now() - sample.at < maxAgeMs)
        return sample.result;
    },
    capture: router.capture,
    prepareNativeReader: async (device, signal) => {
      if (!source.prepare || !isNativeOnlyIosSimulator(device)) return;
      const { simulatorAddressFor } = await import('./core/simctl.ts');
      await source.prepare({
        simulator: simulatorAddressFor(device),
        runtime: await targets.readRuntime(device, signal),
        signal,
      });
    },
    nativeHitTest: async (device, pid, point, signal) => {
      if (!source.hitTest || !isNativeOnlyIosSimulator(device)) return null;
      const { simulatorAddressFor } = await import('./core/simctl.ts');
      return await source.hitTest({
        simulator: simulatorAddressFor(device),
        runtime: await targets.readRuntime(device, signal),
        pid,
        point,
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
