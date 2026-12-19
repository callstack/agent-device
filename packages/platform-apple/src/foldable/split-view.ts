import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { Rect } from '@agent-device/kernel/snapshot';
import {
  isSplitViewContactOrigin,
  splitViewUnavailableError,
} from '@agent-device/contracts/scroll-gesture';
import { IOS_APPLE_DISPLAY_PROBE_TIMEOUT_MS } from '../core/config.ts';
import { readFoldablePanelTable } from './orientation.ts';

/**
 * Converts a Split View contact to the runner's contact origin after checking the lit panel.
 * `readAppWindowFrame` answers the bound app's window frame; a divider drag needs it to prove the
 * divider exists before any touch.
 */
export async function appleSplitViewRunnerPlan(
  device: DeviceInfo,
  plan: GesturePlan,
  signal: AbortSignal | undefined,
  readAppWindowFrame: () => Promise<Rect>,
): Promise<GesturePlan> {
  if (plan.topology !== 'single' || !isSplitViewContactOrigin(plan.contactOrigin)) return plan;
  await requireAppleSplitViewPanel(device, signal);
  if (plan.contactOrigin === 'split-view-divider') {
    await requireAppleSplitViewDivider(device, plan.viewport, readAppWindowFrame, signal);
  }
  const { contactOrigin, ...runnerPlan } = plan;
  return contactOrigin === 'split-view-edge'
    ? { ...runnerPlan, contactOrigin: 'screen-edge' }
    : runnerPlan;
}

// The runner measures the app window and the lit panel in one interface-screen space, so the two
// frames compare directly; the tolerance absorbs sub-point reporting, as the runner's own
// coordinate-space tolerance does.
const PANEL_SURFACE_TOLERANCE = 1;

/**
 * The divider drag refuses when the bound app window fills the plan's viewport, the lit panel
 * surface the gesture itself read: with no second panel beside it there is no divider, and the
 * drag would land on app content as an ordinary pan. An unreadable window frame proves nothing,
 * so it refuses too.
 */
async function requireAppleSplitViewDivider(
  device: DeviceInfo,
  panelSurface: Rect,
  readAppWindowFrame: () => Promise<Rect>,
  signal: AbortSignal | undefined,
): Promise<void> {
  let appWindow: Rect;
  try {
    appWindow = await readAppWindowFrame();
  } catch {
    signal?.throwIfAborted();
    throw splitViewUnavailableError(
      'The app window frame did not answer, so the divider is unproven and nothing was sent',
      { deviceId: device.id, appWindowFrame: 'unreadable' },
    );
  }
  signal?.throwIfAborted();
  if (fillsRect(appWindow, panelSurface)) {
    throw splitViewUnavailableError(
      'Cannot exit Split View because the app already fills the lit panel',
      { deviceId: device.id, appWindow, litPanel: panelSurface },
    );
  }
}

function fillsRect(appWindow: Rect, panelSurface: Rect): boolean {
  return (
    Math.abs(appWindow.x - panelSurface.x) <= PANEL_SURFACE_TOLERANCE &&
    Math.abs(appWindow.y - panelSurface.y) <= PANEL_SURFACE_TOLERANCE &&
    Math.abs(appWindow.width - panelSurface.width) <= PANEL_SURFACE_TOLERANCE &&
    Math.abs(appWindow.height - panelSurface.height) <= PANEL_SURFACE_TOLERANCE
  );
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
