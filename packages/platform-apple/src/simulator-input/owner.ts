import { AppError, discloseDispatch, type ReasonTable } from '@agent-device/kernel/errors';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { Rect } from '@agent-device/kernel/snapshot';

export function displayOwner(snapshot: SnapshotResult, app: string) {
  const pid = snapshot.nodes?.[0]?.pid;
  const viewport = snapshot.viewport;
  if (
    !pid ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    snapshot.foregroundOwnerApp?.bundleId !== app ||
    snapshot.truncated ||
    snapshot.systemSurface ||
    snapshot.targetActivation ||
    !viewport ||
    !(
      viewport.width > 0 &&
      Number.isFinite(viewport.width) &&
      viewport.height > 0 &&
      viewport.width !== viewport.height &&
      Number.isFinite(viewport.height)
    )
  )
    return;
  return { pid, viewport, snapshot };
}

// CGRect excludes the right and bottom edges. Kernel containsPoint includes them.
export function inside(r: Rect, x: number, y: number) {
  return isPositiveFiniteRect(r) && x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
}

export function portraitOwner(snapshot: SnapshotResult, app: string) {
  const owner = displayOwner(snapshot, app);
  if (owner && owner.viewport.width < owner.viewport.height) return owner;
}

const PRESS_REASONS = {
  // The simulator could not verify the press target.
  press: { reason: 'simulator_press_unproven' },
} as const satisfies ReasonTable<'simulator input'>;

export function refuse(reason: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', 'Simulator input was not sent: ' + reason, {
      reason: PRESS_REASONS.press.reason,
    }),
    'no',
  );
}
