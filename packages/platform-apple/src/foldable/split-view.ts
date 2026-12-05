import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { Rect } from '@agent-device/kernel/snapshot';
import {
  isSplitViewContactOrigin,
  splitViewUnavailableError,
} from '@agent-device/contracts/scroll-gesture';
import { IOS_APPLE_DISPLAY_PROBE_TIMEOUT_MS } from '../core/config.ts';
import { readFoldablePanelTable } from './orientation.ts';

function fillsPanelSurface(appWindow: Rect, panelSurface: Rect): boolean {
  return (
    Math.abs(appWindow.x - panelSurface.x) < 1 &&
    Math.abs(appWindow.y - panelSurface.y) < 1 &&
    Math.abs(appWindow.width - panelSurface.width) < 1 &&
    Math.abs(appWindow.height - panelSurface.height) < 1
  );
}

/** Converts a Split View contact to the runner's contact origin after checking the lit panel. */
export async function appleSplitViewRunnerPlan(
  device: DeviceInfo,
  plan: GesturePlan,
  signal: AbortSignal | undefined,
  readAppWindowFrame?: () => Promise<Rect>,
): Promise<GesturePlan> {
  if (plan.topology !== 'single' || !isSplitViewContactOrigin(plan.contactOrigin)) return plan;
  await requireAppleSplitViewPanel(device, signal);
  if (plan.contactOrigin === 'split-view-divider' && readAppWindowFrame) {
    const appWindow = await readAppWindowFrame();
    signal?.throwIfAborted();
    if (fillsPanelSurface(appWindow, plan.viewport)) {
      throw splitViewUnavailableError(
        'Cannot exit Split View because the app already fills the lit panel',
        { deviceId: device.id, appWindow, litPanel: plan.viewport },
      );
    }
  }
  const { contactOrigin, ...runnerPlan } = plan;
  return contactOrigin === 'split-view-edge'
    ? { ...runnerPlan, contactOrigin: 'screen-edge' }
    : runnerPlan;
}

export async function requireAppleSplitViewPanel(
  device: DeviceInfo,
  signal: AbortSignal | undefined,
): Promise<void> {
  const table =
    device.kind === 'simulator'
      ? await readFoldablePanelTable(device, {
          signal,
          timeoutMs: IOS_APPLE_DISPLAY_PROBE_TIMEOUT_MS,
        })
      : ({ kind: 'single-panel' } as const);
  signal?.throwIfAborted();
  const lit = table.kind === 'multi-panel' ? table.inventory : undefined;
  if (!lit?.activeDisplay || lit.ambiguous || lit.activeDisplay.primary) {
    throw splitViewUnavailableError(
      table.kind === 'unreadable'
        ? 'The panel table did not answer, so the lit panel is unknown and nothing was sent'
        : 'Split View needs an iOS simulator with more than one panel and its inner panel lit',
      { deviceId: device.id, panelTable: table.kind },
    );
  }
}
