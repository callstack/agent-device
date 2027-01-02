import { RUNNER_ERROR_CODES } from '@agent-device/apple-runner';
import { setTimeout as delay } from 'node:timers/promises';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import type { Point, RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { displayOwner, inside, readWithoutDispatch } from './owner.ts';

function navigation(snapshot: SnapshotResult, app: string) {
  const owner = displayOwner(snapshot, app);
  const tree = snapshot.nodes;
  const identity = snapshot.comparisonIdentity;
  if (
    !owner ||
    !identity?.lineage.generation ||
    identity.presentationKey.projection !== 'raw' ||
    !tree ||
    tree.some((n) => n.pid !== owner.pid || n.type === 'Alert' || n.type === 'Sheet')
  )
    return;
  const bars = tree.filter((n) => n.type === 'NavigationBar');
  const bar = bars[0];
  if (bars.length !== 1 || !bar?.rect || !bar.identifier?.trim() || bar.visibleToUser === false)
    return;
  const buttons = tree.filter((n) => n.identifier === 'BackButton');
  const button = buttons[0];
  if (
    buttons.length > 1 ||
    (button &&
      (button.type !== 'Button' ||
        button.role !== 'UIAccessibilityBackButtonElement' ||
        button.parentIndex !== bar.index ||
        !button.label?.trim() ||
        button.enabled === false ||
        button.visibleToUser === false))
  )
    return;
  return {
    generation: identity.lineage.generation,
    pid: owner.pid,
    title: bar.identifier,
    bar: bar.rect,
    button,
  };
}

function backTarget(snapshot: SnapshotResult, app: string) {
  const before = navigation(snapshot, app);
  const button = before?.button;
  const frame = button?.rect;
  const point = frame && { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
  if (
    !before ||
    !button ||
    button.hittable !== true ||
    !point ||
    !inside(before.bar, point.x, point.y)
  ) {
    throw discloseDispatch(
      new AppError(
        'COMMAND_FAILED',
        'Back requires one named system back button in the app navigation bar.',
        { reason: RUNNER_ERROR_CODES.BACK_SWIPE_NOT_DISPATCHED.reason },
      ),
      'no',
    );
  }
  return { before, button, point };
}
export async function nativeBack(
  app: string,
  signal: AbortSignal,
  capture: () => Promise<SnapshotResult>,
  tap: (snapshot: SnapshotResult, button: RawSnapshotNode, point: Point) => Promise<void>,
) {
  const snapshot = await readWithoutDispatch(capture);
  const { before, button, point } = backTarget(snapshot, app);
  await tap(snapshot, button, point);
  // A title change alone is not a pop. Require the previous destination to be
  // current and the old back button to stay gone across the transition.
  const deadline = performance.now() + 1000;
  let firstChange: number | undefined;
  try {
    do {
      await delay(firstChange === undefined ? 50 : 150, undefined, { signal });
      const current = await capture();
      if (
        displayOwner(current, app)?.pid !== before.pid ||
        current.comparisonIdentity?.lineage.generation !== before.generation
      )
        break;
      // UIKit can expose both bars during a pop. An ambiguous frame breaks
      // the confirmation pair, but does not authorize another contact.
      const after = navigation(current, app);
      if (
        after &&
        after.title === button.label &&
        after.title !== before.title &&
        after.button?.label !== button.label
      ) {
        if (firstChange !== undefined && performance.now() - firstChange >= 150) return;
        firstChange ??= performance.now();
      } else firstChange = undefined;
    } while (performance.now() < deadline);
  } catch {
    /* A failed observation after the tap cannot prove that the tap failed. */
  }
  throw discloseDispatch(
    new AppError(
      'COMMAND_FAILED',
      'Back was sent but navigation could not be verified. Inspect the current screen before retrying.',
      { reason: RUNNER_ERROR_CODES.BACK_SWIPE_UNVERIFIED.reason },
    ),
    'unknown',
  );
}
