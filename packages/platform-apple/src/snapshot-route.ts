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
import { createSystemSurfaceForegroundProbe } from './system-surface-foreground.ts';
import type {
  CaptureSnapshotInput,
  SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';

export type AppleSnapshotRoute = LaunchObservationPort &
  Omit<SnapshotRouter, 'isBridgeDisabled'> &
  Readonly<{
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
  const source = options.source ?? createSimulatorSnapshotSource(host.hostEnvironment);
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
      observeOnlySupported: true,
      circuit: { scope: 'route' },
    },
    options.systemSurfaceForeground ?? createSystemSurfaceForegroundProbe(),
  );
  const observation = createLaunchObservationProbe({
    source,
    resolveTarget: targets.resolveTarget,
    clock: host.clock,
    isBridgeDisabled: router.isBridgeDisabled,
  });
  return Object.freeze({
    awaitObservable: observation.awaitObservable,
    capture: router.capture,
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
    shutdown: router.shutdown,
  });
}
