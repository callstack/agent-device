import {
  attachSnapshotCompleteTree,
  readSnapshotCompleteTree,
} from '@agent-device/contracts/snapshot-private-evidence';
import type { SnapshotRouter } from '@agent-device/capture-kit/snapshot-router';
import { SnapshotSourceError } from '@agent-device/capture-kit/snapshot-source-channel';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import {
  type CaptureSnapshotInput,
  foregroundOwnerUnprovenError,
  type SnapshotResult,
} from '@agent-device/contracts/snapshot-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { simulatorAddressFor } from './core/simctl.ts';
import { hasSimulatorBridge } from './snapshot-observability.ts';
import type { SimulatorSnapshotSource } from './snapshot-source-facade.ts';
import type { SimulatorSnapshotTargetResolver } from './snapshot-target.ts';

type ForegroundOwnerCaptureDeps = Readonly<{
  readOwner: SimulatorSnapshotSource['readForegroundOwner'];
  targets: Pick<SimulatorSnapshotTargetResolver, 'readRuntime'>;
  clock: PlatformRuntimeHost['clock'];
  router: Pick<SnapshotRouter, 'capture'>;
}>;

/**
 * A bridge that has just started reports no primary app until accessibility automation registers,
 * which takes a moment. Home and every app still name an owner, so only an empty answer is retried,
 * for a bounded window; any other failure refuses at once.
 */
const FOREGROUND_OWNER_REGISTRATION_WINDOW_MS = 3_000;
const FOREGROUND_OWNER_POLL_MS = 100;

/**
 * Captures the app the bridge names as the screen's owner and reports it as `foregroundOwnerApp`.
 * The owner read only selects the app and its pid: the capture reads that exact process under
 * foreground-owner proof, so the bridge requires it to own the screen with a measured full-screen
 * window at every native read, checks the system surface hosts around it, and every fallback
 * refuses.
 */
export async function captureForegroundOwner(
  deps: ForegroundOwnerCaptureDeps,
  device: DeviceInfo,
  input: CaptureSnapshotInput,
  signal: AbortSignal,
): Promise<SnapshotResult> {
  const { appBundleId, pid } = await resolveForegroundOwnerApp(
    deps,
    device,
    signal,
    input.options?.appBundleId,
  );
  const foregroundOwnerProof = { pid };
  const result = await deps.router.capture(
    device,
    {
      ...input,
      options: {
        ...input.options,
        attachForegroundOwner: undefined,
        appBundleId,
        foregroundOwnerProof,
      },
    },
    signal,
    async () => {
      throw foregroundOwnerUnprovenError('bridge-fallback');
    },
  );
  const snapshot = { ...result, foregroundOwnerApp: { bundleId: appBundleId } };
  const tree = input.forPress && readSnapshotCompleteTree(foregroundOwnerProof);
  return tree ? attachSnapshotCompleteTree(snapshot, tree) : snapshot;
}

/**
 * The installed app whose process the bridge names as the primary foreground owner, with a window
 * measured to fill the screen. Exactly one installed app may map to that pid.
 */
async function resolveForegroundOwnerApp(
  deps: ForegroundOwnerCaptureDeps,
  device: DeviceInfo,
  signal: AbortSignal,
  expectedApp?: string,
): Promise<Readonly<{ appBundleId: string; pid: number }>> {
  if (!hasSimulatorBridge(device) || !deps.readOwner) {
    throw foregroundOwnerUnprovenError('no-simulator-bridge');
  }
  const owner = await readForegroundOwner(deps, deps.readOwner, device, signal);
  if (owner.windowGeometry !== 'fullScreen') {
    throw foregroundOwnerUnprovenError(`app-window-${owner.windowGeometry}`);
  }
  const { isSimulatorAppOwner, listRunningIosSimulatorAppsForPid } =
    await import('./core/app-resolution.ts');
  // For a named action the router already resolves the bundle and checks its PID
  // against foregroundOwnerProof before acquisition. Only attach needs reverse discovery.
  if (expectedApp !== undefined) {
    if (!isSimulatorAppOwner(expectedApp))
      throw foregroundOwnerUnprovenError('foreground-owner-not-an-app');
    return { appBundleId: expectedApp, pid: owner.pid };
  }
  let apps: readonly string[];
  try {
    apps = await listRunningIosSimulatorAppsForPid(device, owner.pid);
  } catch {
    signal.throwIfAborted();
    throw foregroundOwnerUnprovenError('foreground-owner-app-probe-failed');
  }
  signal.throwIfAborted();
  if (apps.length === 0) throw foregroundOwnerUnprovenError('foreground-owner-not-an-app');
  if (apps.length > 1) throw foregroundOwnerUnprovenError('foreground-owner-ambiguous');
  return { appBundleId: apps[0]!, pid: owner.pid };
}

async function readForegroundOwner(
  deps: ForegroundOwnerCaptureDeps,
  readOwner: NonNullable<SimulatorSnapshotSource['readForegroundOwner']>,
  device: DeviceInfo,
  signal: AbortSignal,
) {
  let deadline: number | undefined;
  for (;;) {
    let code: string;
    try {
      return await readOwner({
        simulator: simulatorAddressFor(device),
        runtime: await deps.targets.readRuntime(device, signal),
        signal,
      });
    } catch (error) {
      signal.throwIfAborted();
      code =
        error instanceof SnapshotSourceError ? error.failureCode : 'foreground-owner-read-failed';
    }
    const now = deps.clock.now();
    deadline ??= now + FOREGROUND_OWNER_REGISTRATION_WINDOW_MS;
    if (code !== 'foreground-owner-unavailable' || now >= deadline) {
      throw foregroundOwnerUnprovenError(code);
    }
    await deps.clock.sleep(Math.min(FOREGROUND_OWNER_POLL_MS, deadline - now), signal);
  }
}
