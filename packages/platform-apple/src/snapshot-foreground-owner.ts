import { discloseDispatch } from '@agent-device/kernel/errors';
import {
  isNativeOnlyIosSimulator,
  nativeOnlySnapshotRefusal,
  SPRINGBOARD_BUNDLE_ID,
} from './simulator-native-only.ts';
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
 * A named press supplies its target. Other captures first discover the owner. In both cases the
 * bridge must prove full-screen ownership throughout acquisition, and every fallback refuses.
 */
export async function captureForegroundOwner(
  deps: ForegroundOwnerCaptureDeps,
  device: DeviceInfo,
  input: CaptureSnapshotInput,
  signal: AbortSignal,
): Promise<SnapshotResult> {
  const { appBundleId, foregroundOwnerProof } = await resolveForegroundOwnerApp(
    deps,
    device,
    signal,
    input,
  );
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
    async (_request, cause) => {
      if (
        appBundleId === SPRINGBOARD_BUNDLE_ID ||
        (isNativeOnlyIosSimulator(device) && cause.code === 'remote-content-boundary')
      )
        throw discloseDispatch(nativeOnlySnapshotRefusal(cause), 'no');
      throw foregroundOwnerUnprovenError('bridge-fallback');
    },
  );
  const snapshot = { ...result, foregroundOwnerApp: { bundleId: appBundleId } };
  const tree = input.forPress && readSnapshotCompleteTree(foregroundOwnerProof);
  return tree ? attachSnapshotCompleteTree(snapshot, tree) : snapshot;
}

function targetsSpringBoard(input: CaptureSnapshotInput, device: DeviceInfo) {
  return !!(
    input.forPress &&
    input.options?.surface === 'springboard' &&
    input.options.appBundleId === SPRINGBOARD_BUNDLE_ID &&
    isNativeOnlyIosSimulator(device)
  );
}
function uniqueApp(apps: readonly string[]) {
  if (apps.length === 0) throw foregroundOwnerUnprovenError('foreground-owner-not-an-app');
  if (apps.length > 1) throw foregroundOwnerUnprovenError('foreground-owner-ambiguous');
  return apps[0]!;
}
async function resolveForegroundOwnerApp(
  deps: ForegroundOwnerCaptureDeps,
  device: DeviceInfo,
  signal: AbortSignal,
  input: CaptureSnapshotInput,
) {
  const expectedApp = input.options?.appBundleId;
  if (!hasSimulatorBridge(device) || !deps.readOwner) {
    throw foregroundOwnerUnprovenError('no-simulator-bridge');
  }
  const { isSimulatorAppOwner, listRunningIosSimulatorAppsForPid } =
    await import('./core/app-resolution.ts');
  if (expectedApp !== undefined) {
    const systemPress = targetsSpringBoard(input, device);
    if (!systemPress && !isSimulatorAppOwner(expectedApp))
      throw foregroundOwnerUnprovenError('foreground-owner-not-an-app');
    // A named press can prove ownership in the tree read itself. Attach still needs discovery.
    if (input.forPress && !input.options?.foregroundOwnerProof)
      return { appBundleId: expectedApp, foregroundOwnerProof: { resolvedTarget: true } as const };
  }
  const owner = await readForegroundOwner(deps, deps.readOwner, device, signal);
  if (owner.windowGeometry !== 'fullScreen') {
    throw foregroundOwnerUnprovenError(`app-window-${owner.windowGeometry}`);
  }
  const pinned = input.options?.foregroundOwnerProof;
  if (pinned && 'pid' in pinned && pinned.pid !== owner.pid)
    throw foregroundOwnerUnprovenError('foreground-owner-changed');
  const foregroundOwnerProof = { pid: owner.pid };
  if (expectedApp !== undefined) return { appBundleId: expectedApp, foregroundOwnerProof };
  let apps: readonly string[];
  try {
    apps = await listRunningIosSimulatorAppsForPid(device, owner.pid);
  } catch {
    signal.throwIfAborted();
    throw foregroundOwnerUnprovenError('foreground-owner-app-probe-failed');
  }
  signal.throwIfAborted();
  return { appBundleId: uniqueApp(apps), foregroundOwnerProof };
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
