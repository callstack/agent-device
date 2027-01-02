import {
  DEFAULT_IOS_SCROLL_AMOUNT,
  DEFAULT_IOS_SCROLL_DURATION_MS,
  normalizeScrollDurationMs,
} from '@agent-device/contracts/scroll-command';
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
import { type ReasonTable, AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import { sendSimulatorContact, type SimulatorContact } from './simulator-input/contact.ts';
import { inside, displayOwner } from './simulator-input/owner.ts';

const INPUT_REASONS = {
  // The simulator could not verify a safe scroll path.
  scroll: { reason: 'simulator_scroll_unproven' },
} as const satisfies ReasonTable<'simulator input'>;

function refuse(reason: string): never {
  throw discloseDispatch(
    new AppError('COMMAND_FAILED', 'Simulator scroll was not sent: ' + reason, {
      reason: INPUT_REASONS.scroll.reason,
    }),
    'no',
  );
}

function scrollFrame(
  { keyboard }: SnapshotResult,
  screen: NonNullable<ReturnType<typeof displayOwner>>['viewport'],
  direction: ScrollDirectionInput['direction'],
) {
  if (screen.width > screen.height && keyboard?.kind !== 'absent')
    refuse('landscape scrolling requires a hidden keyboard');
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

function planControlledScroll(
  { direction, options }: ScrollDirectionInput,
  frame: import('@agent-device/kernel/snapshot').Rect,
) {
  const container = options.containerRect;
  if (
    container &&
    (!isPositiveFiniteRect(container) ||
      container.y >= frame.height ||
      container.y + container.height <= 0 ||
      container.x >= frame.width ||
      container.x + container.width <= 0)
  )
    refuse('the list is outside the visible viewport');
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
    (direction === 'left' || direction === 'right') &&
    (!inside(container, x1, y1) || !inside(container, x2, y2))
  )
    refuse('no swipe lane inside the list');
  if (options.startOccluders?.some((r) => !isPositiveFiniteRect(r) || inside(r, x1, y1)))
    refuse('the start point is covered');
  if (Math.hypot(x1 - x2, y1 - y2) <= 12) refuse('insufficient travel for the initial drag');
  return plan;
}

export async function scrollOnSimulator(
  input: ScrollDirectionInput,
  sender: Pick<SimulatorContact, 'address' | 'runtimeLifetime'> & { signal: AbortSignal },
  capture: (app: string, signal: AbortSignal) => Promise<SnapshotResult>,
) {
  const { signal } = sender;
  signal.throwIfAborted();
  const { direction, options, target } = input;
  const app = target?.appBundleId;
  if (!app || app === 'com.apple.springboard' || input.execution?.surface === 'springboard')
    refuse('an app session is required');
  if (options.releaseBehavior !== 'controlled') refuse('only controlled gestures are supported');
  // Match the Apple runner's minimum travel time. The settled lift follows travel.
  const travelMs = Math.max(
    16,
    normalizeScrollDurationMs(options.durationMs) ?? DEFAULT_IOS_SCROLL_DURATION_MS,
  );
  assertScrollGestureInput(options);
  async function measure(bundleId: string, readSignal: AbortSignal) {
    const snapshot = await capture(bundleId, readSignal).catch((error: unknown) => {
      if (error instanceof AppError) throw discloseDispatch(error, 'no');
      throw error;
    });
    readSignal.throwIfAborted();
    const owner = displayOwner(snapshot, bundleId);
    const generation = snapshot.comparisonIdentity?.lineage.generation;
    if (!owner || !generation) refuse('a complete capture of the foreground app is required');
    return { ...owner, generation, ...scrollFrame(snapshot, owner.viewport, direction) };
  }
  const { pid, generation, viewport, frame, keyboardMinY } = await measure(app, signal);
  const plan = planControlledScroll(input, frame);
  const { x1, y1, x2, y2 } = plan;
  await sendSimulatorContact({
    ...sender,
    expectedPid: pid,
    viewport,
    settledScroll: true,
    points: [
      { x: x1, y: y1, ms: 0 },
      { x: x2, y: y2, ms: travelMs },
    ],
    beforeDispatch: async (readSignal) => {
      const current = await measure(app, readSignal);
      if (
        pid !== current.pid ||
        generation !== current.generation ||
        viewport.width !== current.viewport.width ||
        viewport.height !== current.viewport.height ||
        keyboardMinY !== current.keyboardMinY
      )
        refuse('the foreground app, display or keyboard changed before dispatch');
    },
  });
  return decodeScrollDirectionResult({
    ...plan,
    ...(keyboardMinY === undefined ? {} : { keyboardMinY, keyboardAvoided: true }),
  });
}
