import { interpretIosNode } from '@agent-device/capture-kit/ios-node-interpretation';
import type { Point, RawSnapshotNode, Rect } from '@agent-device/kernel/snapshot';
import type { ElementSelectorKey } from '@agent-device/contracts/interactor-types';
import type { AppleRunnerCommandOptions, RunnerSurface } from '@agent-device/apple-runner';
import { isHandheldAppleDevice, type DeviceInfo } from '@agent-device/kernel/device';
import { runAppleRunnerCommand } from './runner-client.ts';

/** The runner's `touchReceiver` read: the hit test at `point`, walked up to `targetRect`. */
export async function readAppleRunnerTouchReceiver(
  device: DeviceInfo,
  point: Point,
  targetRect: Rect,
  appBundleId: string | undefined,
  options: AppleRunnerCommandOptions,
  surface?: RunnerSurface,
): Promise<Record<string, unknown>> {
  return await runAppleRunnerCommand(
    device,
    {
      command: 'touchReceiver',
      x: point.x,
      y: point.y,
      targetRect,
      appBundleId,
      ...(surface ? { surface } : {}),
    },
    options,
  );
}

/** The single Apple runner `querySelector` command builder shared by bound and safety-probe reads. */
export async function queryAppleRunnerSelector(
  device: DeviceInfo,
  selector: Readonly<{ key: ElementSelectorKey; value: string }>,
  appBundleId: string | undefined,
  options: AppleRunnerCommandOptions,
  probe?: 'hittability',
  surface?: RunnerSurface,
): Promise<Record<string, unknown>> {
  const result = await runAppleRunnerCommand(
    device,
    {
      command: 'querySelector',
      selectorKey: selector.key,
      selectorValue: selector.value,
      appBundleId,
      ...(surface ? { surface } : {}),
      ...(probe === 'hittability' ? { hittabilityProbe: true } : {}),
    },
    options,
  );
  return {
    ...result,
    ...(Array.isArray(result.nodes)
      ? {
          nodes: (result.nodes as RawSnapshotNode[]).map((node) =>
            interpretIosNode(node, {
              reactNativeValue: isHandheldAppleDevice(device),
            }),
          ),
        }
      : {}),
  };
}
