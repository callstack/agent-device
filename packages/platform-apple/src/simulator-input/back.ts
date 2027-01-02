import { areCapturedRectsAtSamePosition } from '@agent-device/kernel/rect-center';
import { RUNNER_ERROR_CODES } from '@agent-device/apple-runner';
import { setTimeout as delay } from 'node:timers/promises';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
  discloseDispatch,
} from '@agent-device/kernel/errors';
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
        'Back requires one visible, hittable system back button in the app navigation bar.',
        { reason: RUNNER_ERROR_CODES.BACK_SWIPE_NOT_DISPATCHED.reason },
      ),
      'no',
    );
  }
  return { before, button, point };
}

type Capture = () => Promise<SnapshotResult>;

async function initialTarget(capture: Capture, app: string, signal: AbortSignal) {
  const snapshot = await capture();
  const target = backTarget(snapshot, app);
  if (target.button.label?.trim()) return { snapshot, ...target };
  await delay(50, undefined, { signal });
  const current = await capture();
  const live = backTarget(current, app);
  if (
    live.before.pid !== target.before.pid ||
    live.before.generation !== target.before.generation ||
    live.before.title !== target.before.title ||
    !areCapturedRectsAtSamePosition(live.button.rect, target.button.rect) ||
    live.button.label?.trim()
  ) {
    throw new AppError('COMMAND_FAILED', 'The navigation bar changed before Back.', {
      reason: RUNNER_ERROR_CODES.BACK_SWIPE_NOT_DISPATCHED.reason,
    });
  }
  return { snapshot: current, ...live };
}

function showsPop(after: ReturnType<typeof navigation>, title: string, label: string | undefined) {
  if (!after) return false;
  if (!after.button) return true;
  if (!label) return after.title !== title;
  const next = after.button.label?.trim();
  return !!next && next !== label;
}

type PopResult = { confirmed: true } | { confirmed: false; barTitleAfter?: string };

async function confirmPop(
  app: string,
  signal: AbortSignal,
  capture: Capture,
  before: ReturnType<typeof backTarget>['before'],
): Promise<PopResult> {
  let barTitleAfter: string | undefined;
  const deadline = performance.now() + 1000;
  let firstChange: number | undefined;
  const label = before.button?.label?.trim();

  do {
    await delay(firstChange === undefined ? 50 : 150, undefined, { signal });
    const current = await capture();
    signal.throwIfAborted();
    if (
      displayOwner(current, app)?.pid !== before.pid ||
      current.comparisonIdentity?.lineage.generation !== before.generation
    )
      break;
    // A labeled button can survive a refused pop while the screen retitles itself.
    const after = navigation(current, app);
    if (showsPop(after, before.title, label)) {
      if (firstChange !== undefined && performance.now() - firstChange >= 150)
        return { confirmed: true };
      firstChange ??= performance.now();
    } else {
      firstChange = undefined;
      barTitleAfter = after?.title;
    }
  } while (performance.now() < deadline);

  return { confirmed: false, barTitleAfter };
}

export async function nativeBack(
  app: string,
  signal: AbortSignal,
  capture: Capture,
  tap: (snapshot: SnapshotResult, button: RawSnapshotNode, point: Point) => Promise<void>,
) {
  const { snapshot, before, button, point } = await readWithoutDispatch(() =>
    initialTarget(capture, app, signal),
  );
  await tap(snapshot, button, point);
  let barTitleAfter: string | undefined;
  try {
    const result = await confirmPop(app, signal, capture, before);
    if (result.confirmed) return;
    barTitleAfter = result.barTitleAfter;
  } catch (error) {
    if (signal.aborted || isRequestCanceledError(error))
      throw createRequestCanceledError({ dispatched: 'unknown' }, error);
  }
  throw discloseDispatch(
    new AppError(
      'COMMAND_FAILED',
      'Back was sent but navigation could not be verified. Inspect the current screen before retrying.',
      {
        reason: RUNNER_ERROR_CODES.BACK_SWIPE_UNVERIFIED.reason,
        ...(barTitleAfter &&
          barTitleAfter !== before.title && { barTitleBefore: before.title, barTitleAfter }),
      },
    ),
    'unknown',
  );
}
