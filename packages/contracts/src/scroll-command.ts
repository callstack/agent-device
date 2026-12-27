import { AppError } from '@agent-device/kernel/errors';
import type { SettleObservation } from './interaction.ts';
import type { ScrollDirection } from './scroll-gesture.ts';
import { SCROLL_REASONS } from './scroll-reasons.ts';
import type { Rect } from '@agent-device/kernel/snapshot';
import type { ResponseCoordinates } from '@agent-device/kernel/contracts';

export const SCROLL_DURATION_MAX_MS = 10_000;
export const SCROLL_UNTIL_MAX_PASSES = 200;
export const DEFAULT_SCROLL_UNTIL_PASSES = 12;
export const DEFAULT_MOBILE_SCROLL_DURATION_MS = 300;
export const DEFAULT_IOS_SCROLL_DURATION_MS = 400;
export const DEFAULT_IOS_SCROLL_AMOUNT = 0.65;
/**
 * `scroll refresh` is a directional scroll with these defaults. iOS commits a refresh only for a
 * slow pull that starts on the list: 0/5 at the 400ms default, 5/5 at 1200ms.
 */
export const DEFAULT_REFRESH_PULL_DURATION_MS = 1200;
export const DEFAULT_REFRESH_PULL_AMOUNT = 0.4;

export type ScrollReleaseBehavior = 'controlled' | 'inertial';

/**
 * What a directional scroll could establish about content movement.
 * - `moved` means the surface changed.
 * - `at-edge` means it stayed the same with no hidden content in that direction.
 * - `unchanged` means no change was observed. This alone says nothing about the edge.
 * - `unobserved` means there was too little evidence, for example when only the status bar changed.
 *
 * If the check confirms no movement in a container with more content in that direction,
 * the command fails with `scroll_no_progress`.
 */
export type ScrollMovementObservation = 'moved' | 'at-edge' | 'unchanged' | 'unobserved';

export type ScrollDistanceOptions = {
  amount?: number;
  pixels?: number;
};

export type ScrollTimingOptions = {
  durationMs?: number;
};

export type ScrollCommandOptions = ScrollDistanceOptions & ScrollTimingOptions;

/**
 * The scroll container the caller resolved from the current tree, in the snapshot's absolute space.
 * An owner that plans its own swipe keeps both endpoints inside it (#2714); an owner without that
 * planner ignores it.
 */
export type ScrollContainerTarget = {
  containerRect?: Rect;
  /** Overlapping siblings the runner must avoid at touch-down after measuring the keyboard. */
  startOccluders?: Rect[];
};

/**
 * Set on a `--until` pass whose request names no distance or duration: the uncovered list that
 * pass's capture measured. An owner that stops the finger before it lifts may size the swipe to
 * this list. Every other owner ignores it and keeps its default swipe, because content that coasts
 * after the lift can carry a row past two reads.
 */
type ScrollListPass = { listPassRect?: Rect };

export type ScrollExecutionOptions = ScrollCommandOptions &
  ScrollContainerTarget &
  ScrollListPass & {
    releaseBehavior?: ScrollReleaseBehavior;
  };

export type ResolvedScrollExecutionOptions = ScrollCommandOptions &
  ScrollContainerTarget &
  ScrollListPass & {
    releaseBehavior: ScrollReleaseBehavior;
  };

export function resolveScrollExecutionOptions(
  options: ScrollCommandOptions,
  edge?: 'top' | 'bottom',
): ResolvedScrollExecutionOptions {
  return {
    ...options,
    releaseBehavior: edge === undefined ? 'controlled' : 'inertial',
  };
}

export function assertExclusiveScrollDistanceInputs(
  options: ScrollDistanceOptions,
  message = 'scroll accepts either a relative amount or --pixels, not both',
): void {
  if (options.amount !== undefined && options.pixels !== undefined) {
    throw new AppError('INVALID_ARGS', message);
  }
}

/**
 * `top`/`bottom` are scroll-to-extreme requests that already carry a stop condition, so pairing one
 * with `--until` names two and the request has no single meaning. Rejected at the surface rather
 * than resolved by precedence, so neither stop condition can silently win.
 */
export function assertScrollUntilCompatible(
  input: Readonly<{
    edge?: 'top' | 'bottom';
    refresh?: boolean;
    until?: string;
    maxPasses?: number;
  }>,
): void {
  if (input.maxPasses !== undefined) {
    if (input.until === undefined) {
      throw new AppError('INVALID_ARGS', 'scroll maxPasses requires until', {
        reason: SCROLL_REASONS.maxPassesRequiresUntil.reason,
      });
    }
    if (
      !Number.isInteger(input.maxPasses) ||
      input.maxPasses < 1 ||
      input.maxPasses > SCROLL_UNTIL_MAX_PASSES
    ) {
      throw new AppError(
        'INVALID_ARGS',
        `scroll maxPasses must be an integer from 1 to ${SCROLL_UNTIL_MAX_PASSES}`,
        {
          reason: SCROLL_REASONS.maxPassesInvalid.reason,
        },
      );
    }
  }
  if (input.until === undefined) return;
  if (input.refresh) {
    throw new AppError('INVALID_ARGS', 'scroll refresh pulls once and cannot take --until');
  }
  if (input.edge === undefined) return;
  throw new AppError(
    'INVALID_ARGS',
    `scroll ${input.edge} already scrolls to the ${input.edge} edge and cannot take --until`,
    {
      hint: `Use scroll ${input.edge === 'bottom' ? 'down' : 'up'} --until <selector> to stop at the target, or scroll ${input.edge} to reach the edge.`,
    },
  );
}

export function normalizeScrollDurationMs(
  durationMs: number | undefined,
  options: { field?: string; invalidMessage?: string; max?: number } = {},
): number | undefined {
  if (durationMs === undefined) return undefined;
  const field = options.field ?? 'scroll durationMs';
  const max = options.max ?? SCROLL_DURATION_MAX_MS;
  const invalidMessage = options.invalidMessage ?? `${field} must be a non-negative integer`;
  if (!Number.isFinite(durationMs) || !Number.isInteger(durationMs) || durationMs < 0) {
    throw new AppError('INVALID_ARGS', invalidMessage);
  }
  if (durationMs > max) {
    throw new AppError('INVALID_ARGS', `${field} must be a non-negative integer at most ${max}`);
  }
  return durationMs;
}

/**
 * Reports the resolved direction. A zero-pass result can echo `amount` or `pixels`.
 * The platform can report `durationMs`, gesture endpoints and a reference frame.
 * Request `settle` for a post-action check.
 */
export type ScrollCommandResult = {
  direction: ScrollDirection;
  /** Set for `top`/`bottom` requests: the extreme being scrolled to. */
  edge?: 'top' | 'bottom';
  /** Set for `--until` requests: the selector the passes stopped on. */
  until?: string;
  /** Edge and until scrolls only: how many scroll-and-check passes ran. */
  passes?: number;
  amount?: number;
  pixels?: number;
  durationMs?: number;
  message?: string;
  settle?: SettleObservation;
  /**
   * `amount`, `pixels` and `durationMs` describe the gesture. They cannot tell you how far
   * the content moved. Only `moved` confirms a change. `at-edge` means the content stayed
   * still and no more content was detected in that direction. `unchanged` leaves the edge
   * uncertain. An absent or `unobserved` value gives no evidence of movement.
   * Edge and until scrolls check each pass and omit this field. It is also absent for
   * non-swipe scrolling such as the Linux wheel, runtimes without snapshot capture, and
   * requests with `settle: true` or `postGestureStabilization: false`.
   * Use a capture or `settle` to check the effect separately.
   */
  movement?: ScrollMovementObservation;
  /**
   * True when the swipe was clipped above the keyboard. The platform may report a shortened
   * `referenceHeight` for `pixels`. Absence gives no evidence about the keyboard.
   * If there is no room to swipe, the command fails with `scroll_keyboard_occludes_surface`.
   */
  keyboardAvoided?: true;
  /** The keyboard's edge in the same unit as the gesture coordinates, when the swipe was clipped. */
  keyboardMinY?: number;
  /** The unit of `pixels` and `keyboardMinY`, present when the request asked for `coordinateUnit: 'dp'`. */
  coordinates?: ResponseCoordinates;
};
