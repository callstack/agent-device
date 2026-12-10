import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  createSnapshotRouter,
  type SnapshotRouter,
} from '@agent-device/capture-kit/snapshot-router';
import {
  SnapshotSourceError,
  type SystemSurfaceForegroundProbe,
} from '@agent-device/capture-kit/snapshot-source-channel';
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
import {
  type CaptureSnapshotInput,
  foregroundOwnerUnprovenError,
  type SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { simulatorAddressFor } from './core/simctl.ts';

/**
 * A bridge that has just started reports no primary app until accessibility automation registers,
 * which takes a moment. Home and every app still name an owner, so only an empty answer is retried,
 * for a bounded window; any other failure refuses at once.
 */
const FOREGROUND_OWNER_REGISTRATION_WINDOW_MS = 3_000;
const FOREGROUND_OWNER_POLL_MS = 100;

async function readForegroundOwner(
  source: SimulatorSnapshotSource,
  targets: SimulatorSnapshotTargetResolver,
  clock: PlatformRuntimeHost['clock'],
  device: DeviceInfo,
  signal: AbortSignal,
): Promise<Readonly<{ pid: number; windowFillsScreen: boolean }>> {
  let deadline: number | undefined;
  for (;;) {
    let code: string;
    try {
      return await source.readForegroundOwner({
        simulator: simulatorAddressFor(device),
        runtime: await targets.readRuntime(device),
        signal,
      });
    } catch (error) {
      signal.throwIfAborted();
      code =
        error instanceof SnapshotSourceError ? error.failureCode : 'foreground-owner-read-failed';
    }
    const now = clock.now();
    deadline ??= now + FOREGROUND_OWNER_REGISTRATION_WINDOW_MS;
    if (code !== 'foreground-owner-unavailable' || now >= deadline) {
      throw foregroundOwnerUnprovenError(code);
    }
    await clock.sleep(Math.min(FOREGROUND_OWNER_POLL_MS, deadline - now), signal);
  }
}

/**
 * The installed app whose process the bridge names as the primary foreground owner, with a window
 * that fills the screen. This only selects the app; the capture that follows proves it kept the
 * screen for the whole read.
 */
async function resolveForegroundOwnerApp(
  source: SimulatorSnapshotSource,
  targets: SimulatorSnapshotTargetResolver,
  clock: PlatformRuntimeHost['clock'],
  device: DeviceInfo,
  signal: AbortSignal,
): Promise<string> {
  if (!hasSimulatorBridge(device)) throw foregroundOwnerUnprovenError('no-simulator-bridge');
  const owner = await readForegroundOwner(source, targets, clock, device, signal);
  if (!owner.windowFillsScreen) throw foregroundOwnerUnprovenError('app-window-not-full-screen');
  const { resolveRunningIosSimulatorAppForPid } = await import('./core/app-resolution.ts');
  const appBundleId = await resolveRunningIosSimulatorAppForPid(device, owner.pid);
  signal.throwIfAborted();
  if (!appBundleId) throw foregroundOwnerUnprovenError('foreground-owner-not-an-app');
  return appBundleId;
}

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
      const appBundleId = await resolveForegroundOwnerApp(
        source,
        targets,
        host.clock,
        device,
        signal,
      );
      const result = await router.capture(
        device,
        {
          ...input,
          options: {
            ...input.options,
            attachForegroundOwner: undefined,
            appBundleId,
            requireForegroundOwnerProof: true,
          },
        },
        signal,
        async () => {
          throw foregroundOwnerUnprovenError('bridge-fallback');
        },
      );
      return { ...result, foregroundOwnerApp: { bundleId: appBundleId } };
    },
    shutdown: router.shutdown,
  });
}
