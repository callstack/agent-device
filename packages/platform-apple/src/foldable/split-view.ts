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

// The pane refusals happen on a correct Duo, so the inner-panel hint would misdirect: the
// recovery is entering Split View, not lighting a panel.
const DIVIDER_REFUSAL_HINT =
  'Enter Split View first: run gesture swipe split-view-left or split-view-right, then open the second app.';
const WINDOW_READ_REFUSAL_HINT = 'Take a snapshot to see the screen, then retry.';

/**
 * The divider drag needs positive evidence that the bound app shares the lit panel: its window
 * frame, from the one window read, must be a side-by-side pane of the plan's viewport, the lit
 * panel surface the gesture itself read. Any other window leaves the divider unproven, and the
 * drag would land on app content as an ordinary pan, so it refuses before any touch. An
 * unreadable window frame proves nothing and refuses too.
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
  } catch (error) {
    signal?.throwIfAborted();
    throw splitViewUnavailableError(
      'The app window frame did not answer, so the divider is unproven and nothing was sent',
      { deviceId: device.id, appWindowFrame: 'unreadable' },
      { hint: WINDOW_READ_REFUSAL_HINT, cause: error },
    );
  }
  signal?.throwIfAborted();
  if (!isSideBySidePane(appWindow, panelSurface)) {
    throw splitViewUnavailableError(
      fillsRect(appWindow, panelSurface)
        ? 'Cannot exit Split View because the app already fills the lit panel'
        : 'Cannot exit Split View because the app window is not a side-by-side pane of the lit panel',
      { deviceId: device.id, appWindow, litPanel: panelSurface },
      { hint: DIVIDER_REFUSAL_HINT },
    );
  }
}

/**
 * The window shape a verified Duo Split View pane has: the full panel height, docked on the
 * panel's left or right edge within the tolerance, strictly narrower than the panel, every
 * corner inside it. The read measures this window shape, not the divider itself. A window that
 * only fails to fill the panel — a centered sheet, a shortened inset window, a reading past the
 * panel edge — is not such a pane.
 */
function isSideBySidePane(appWindow: Rect, panelSurface: Rect): boolean {
  const insidePanel =
    appWindow.x >= panelSurface.x - PANEL_SURFACE_TOLERANCE &&
    appWindow.y >= panelSurface.y - PANEL_SURFACE_TOLERANCE &&
    appWindow.x + appWindow.width <=
      panelSurface.x + panelSurface.width + PANEL_SURFACE_TOLERANCE &&
    appWindow.y + appWindow.height <=
      panelSurface.y + panelSurface.height + PANEL_SURFACE_TOLERANCE;
  if (!insidePanel) return false;
  const fullHeight =
    Math.abs(appWindow.y - panelSurface.y) <= PANEL_SURFACE_TOLERANCE &&
    Math.abs(appWindow.height - panelSurface.height) <= PANEL_SURFACE_TOLERANCE;
  if (!fullHeight) return false;
  const atLeftEdge = Math.abs(appWindow.x - panelSurface.x) <= PANEL_SURFACE_TOLERANCE;
  const atRightEdge =
    Math.abs(appWindow.x + appWindow.width - (panelSurface.x + panelSurface.width)) <=
    PANEL_SURFACE_TOLERANCE;
  const narrowerThanPanel = appWindow.width < panelSurface.width - PANEL_SURFACE_TOLERANCE;
  return (atLeftEdge || atRightEdge) && narrowerThanPanel;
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
