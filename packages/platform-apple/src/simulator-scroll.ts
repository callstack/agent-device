import { DEFAULT_IOS_SCROLL_AMOUNT } from '@agent-device/contracts/scroll-command';
import {
  assertScrollGestureInput,
  buildScrollGesturePlan,
  clipScrollViewportAboveKeyboard,
  scrollKeyboardOccludesSurfaceError,
} from '@agent-device/contracts/scroll-gesture';
import {
  decodeScrollDirectionResult,
  type ScrollDirectionInput,
} from '@agent-device/contracts/scroll-runtime';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import type { Rect } from '@agent-device/kernel/snapshot';

function refuse(reason: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', 'Simulator scroll was not sent: ' + reason, {
      reason: 'simulator_scroll_unproven',
    }),
    'no',
  );
}

function inside(r: Rect, x: number, y: number) {
  return x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
}

function scrollFrame(snapshot: SnapshotResult, direction: ScrollDirectionInput['direction']) {
  const { viewport, keyboard } = snapshot;
  if (!viewport || viewport.width >= viewport.height) refuse('a portrait viewport is required');
  const screen = { x: 0, y: 0, ...viewport };
  if (keyboard?.kind === 'absent' && keyboard.treeBound) return { frame: screen };
  if (
    (keyboard?.kind !== 'derived' && keyboard?.kind !== 'visible') ||
    !keyboard.treeBound ||
    !isPositiveFiniteRect(keyboard.frame)
  )
    refuse('keyboard bounds are unknown');
  const keys = keyboard.frame;
  if (keys.x !== 0 || keys.width !== screen.width || keys.y + keys.height !== screen.height)
    refuse('keyboard is moving or undocked');
  const clip = clipScrollViewportAboveKeyboard(screen, keys);
  if (clip.kind === 'occluded')
    throw discloseDispatch(
      scrollKeyboardOccludesSurfaceError(direction, { ...clip, viewportHeight: screen.height }),
      'no',
    );
  if (clip.kind !== 'avoided') refuse('keyboard is outside the viewport');
  return { frame: clip.viewport, keyboardMinY: clip.keyboardMinY };
}

export async function scrollOnSimulator(
  input: ScrollDirectionInput,
  signal: AbortSignal,
  captureForegroundOwner: () => Promise<SnapshotResult>,
  send: (points: { x: number; y: number; ms: number }[], expectedPid: number) => Promise<void>,
) {
  signal.throwIfAborted();
  const { direction, options, target } = input;
  const app = target?.appBundleId;
  if (!app || input.execution?.surface === 'springboard') refuse('an app session is required');
  if (
    options.durationMs !== undefined ||
    options.releaseBehavior !== 'controlled' ||
    (direction !== 'up' && direction !== 'down')
  )
    refuse('only default vertical controlled gestures are supported');
  assertScrollGestureInput(options);
  const snapshot = await captureForegroundOwner();
  signal.throwIfAborted();
  if (
    snapshot.foregroundOwnerApp?.bundleId !== app ||
    snapshot.systemSurface ||
    snapshot.truncated ||
    snapshot.targetActivation
  )
    refuse('foreground ownership or full tree unavailable');
  const pid = snapshot.nodes?.[0]?.pid;
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0)
    refuse('foreground process is unknown');
  const { frame, keyboardMinY } = scrollFrame(snapshot, direction);
  const container = options.containerRect;
  const plan = buildScrollGesturePlan({
    direction,
    referenceWidth: frame.width,
    referenceHeight: frame.height,
    container,
    amount:
      options.pixels === undefined ? (options.amount ?? DEFAULT_IOS_SCROLL_AMOUNT) : undefined,
    pixels: options.pixels,
  });
  const { x1, y1, x2, y2 } = plan;
  if (
    container &&
    (!isPositiveFiniteRect(container) || !inside(container, x1, y1) || !inside(container, x2, y2))
  )
    refuse('no swipe lane inside the list');
  if (options.startOccluders?.some((r) => !isPositiveFiniteRect(r) || inside(r, x1, y1)))
    refuse('the start point is covered');
  if (Math.abs(y1 - y2) <= 12) refuse('insufficient travel for the initial drag');
  await send(
    [
      { x: x1, y: y1, ms: 0 },
      { x: x2, y: y2, ms: 250 },
    ],
    pid,
  );
  return decodeScrollDirectionResult({
    ...plan,
    ...(keyboardMinY === undefined ? {} : { keyboardMinY, keyboardAvoided: true }),
  });
}
