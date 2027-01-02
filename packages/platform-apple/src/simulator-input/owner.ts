import { readSnapshotViewportEvidence } from '@agent-device/contracts/capture';
import {
  AppError,
  asAppError,
  discloseDispatch,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { Rect } from '@agent-device/kernel/snapshot';

export function displayOwner(snapshot: SnapshotResult, app: string) {
  const pid = snapshot.nodes?.[0]?.pid;
  const evidence = readSnapshotViewportEvidence(snapshot.nodes);
  if (evidence?.kind !== 'reported' || evidence.rect.x !== 0 || evidence.rect.y !== 0) return;
  const viewport = evidence.rect;
  if (
    !pid ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    snapshot.foregroundOwnerApp?.bundleId !== app ||
    snapshot.producer !== 'simulator-ax-bridge' ||
    snapshot.truncated !== false ||
    snapshot.systemSurface ||
    snapshot.targetActivation ||
    !isPositiveFiniteRect(viewport) ||
    viewport.width === viewport.height
  )
    return;
  return { pid, viewport };
}

// CGRect excludes the right and bottom edges. Kernel containsPoint includes them.
export function inside(r: Rect, x: number, y: number) {
  return isPositiveFiniteRect(r) && x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
}

const PRESS_REASONS = {
  // The simulator could not verify the press target.
  press: { reason: 'simulator_press_unproven' },
} as const satisfies ReasonTable<'simulator input'>;

export function refuse(reason: string, proofFailure?: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', 'Simulator input was not sent: ' + reason, {
      reason: PRESS_REASONS.press.reason,
      ...(proofFailure ? { proofFailure } : {}),
    }),
    'no',
  );
}

export async function readWithoutDispatch<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw discloseDispatch(asAppError(error), 'no');
  }
}
