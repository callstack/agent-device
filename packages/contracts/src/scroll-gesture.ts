import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type {
  GestureContactOrigin,
  PointerTrajectorySample,
  SinglePointerTrajectory,
} from './gesture-plan-types.ts';
import { SCROLL_REASONS } from './scroll-reasons.ts';
import { defineStringEnum } from './string-enum.ts';
import { isViewportRootNode } from './snapshot-visibility.ts';
import type { Point, Rect, SnapshotNode } from '@agent-device/kernel/snapshot';
import type { ScrollExecutionOptions, ScrollReleaseBehavior } from './scroll-command.ts';

// What a caller may ASK for, as opposed to `ScrollDirection` (what the gesture resolves to):
// `top`/`bottom` are scroll-to-extreme requests with no direction of their own, and `refresh` is one
// slow pull down at the top. Declared here rather than in the command runtime that resolves them,
// so the public `ScrollOptions` can be stated without depending on `commands/`.
export const SCROLL_INPUT_DIRECTIONS = [
  'up',
  'down',
  'left',
  'right',
  'top',
  'bottom',
  'refresh',
] as const;
export type ScrollInputDirection = (typeof SCROLL_INPUT_DIRECTIONS)[number];

export const SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
export type ScrollDirection = (typeof SCROLL_DIRECTIONS)[number];
export const SWIPE_PRESETS = [
  'left',
  'right',
  'left-edge',
  'right-edge',
  'split-view-left',
  'split-view-right',
  'split-view-exit',
] as const;
export type SwipePreset = (typeof SWIPE_PRESETS)[number];
/** Presets that enter or leave Split View on a foldable iOS simulator. */
export type SplitViewSwipePreset = Extract<SwipePreset, `split-view-${string}`>;
export function isSplitViewSwipePreset(preset: SwipePreset): preset is SplitViewSwipePreset {
  return preset.startsWith('split-view-');
}
export function isSplitViewContactOrigin(
  origin: GestureContactOrigin | undefined,
): origin is 'split-view-edge' | 'split-view-divider' {
  return origin === 'split-view-edge' || origin === 'split-view-divider';
}
/** Why a Split View swipe preset was refused before any touch went down. */
const SPLIT_VIEW_GESTURE_REASONS = {
  // Split View presets need an iOS simulator with more than one panel and its inner panel lit.
  // `split-view-exit` also needs its window frame read as a full-height left or right pane,
  // narrower than the lit panel; any other window leaves the divider unproven, so nothing is
  // sent.
  unavailable: { reason: 'split_view_unavailable' },
} as const satisfies ReasonTable<'gesture'>;
/**
 * The refusal for a Split View preset on a device or backend without Split View. `disclosure`
 * overrides the default hint when the refusal is not about the panel, and carries the read's own
 * error as `cause` so a converted failure stays visible.
 */
export function splitViewUnavailableError(
  message: string,
  details?: Record<string, unknown>,
  disclosure?: { hint?: string; cause?: unknown },
): AppError {
  return new AppError(
    'UNSUPPORTED_OPERATION',
    message,
    {
      ...details,
      reason: SPLIT_VIEW_GESTURE_REASONS.unavailable.reason,
      dispatched: 'no',
      hint: disclosure?.hint ?? 'Use an iPhone Duo simulator with its inner panel lit.',
    },
    disclosure?.cause,
  );
}
const SCREEN_EDGE_SWIPE_PRESETS: ReadonlySet<SwipePreset> = new Set(['left-edge', 'right-edge']);
/** Edge presets drive screen-edge gestures, such as a back swipe. */
export function isScreenEdgeSwipePreset(preset: SwipePreset): boolean {
  return SCREEN_EDGE_SWIPE_PRESETS.has(preset);
}
export const SWIPE_PATTERNS = ['one-way', 'ping-pong'] as const;
export type SwipePattern = (typeof SWIPE_PATTERNS)[number];
export const SWIPE_REPETITION_MAX = 200;
export const SWIPE_PAUSE_MAX_MS = 10_000;
export const SWIPE_SERIES_MAX_SCHEDULED_DURATION_MS = 60_000;
const SCROLL_DIRECTION_ENUM = defineStringEnum(SCROLL_DIRECTIONS, {
  message: (direction) => `Unknown direction: ${direction}`,
});

export type TransformGestureParams = {
  x: number;
  y: number;
  dx: number;
  dy: number;
  scale: number;
  degrees: number;
  durationMs?: number;
};

export type GestureReferenceFrame = {
  referenceWidth: number;
  referenceHeight: number;
};

type GesturePoint = {
  x: number;
  y: number;
};

export type ScrollGestureOptions = {
  direction: ScrollDirection;
  amount?: number;
  pixels?: number;
  referenceWidth: number;
  referenceHeight: number;
  /**
   * Where the reference frame sits in the space the caller dispatches. The planner subtracts
   * this from `container`, plans inside the zero-origin frame, then adds it to every endpoint.
   * Omit it when that frame already starts at (0, 0).
   */
  referenceOrigin?: Point;
  /**
   * The scroll container the swipe is meant for, in the same space as `referenceOrigin`
   * (the frame's own zero-origin space when the origin is omitted).
   * Both endpoints stay strictly inside its intersection with the padded frame (#2714): a span
   * that already fits is unchanged, one that leaves it is moved in, and one longer than it is
   * shortened. A container the padding leaves nothing of along the scrolled axis gets the padded
   * swipe unchanged, since the safe bounds outrank the container.
   */
  container?: Rect;
};

export type ScrollGesturePlan = {
  direction: ScrollDirection;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  referenceWidth: number;
  referenceHeight: number;
  amount?: number;
  /** The span dispatched, which is less than `requestedPixels` when the container shortened it. */
  pixels: number;
  /** Present only when the container shortened the swipe: the span the padded frame would carry. */
  requestedPixels?: number;
};

export type SwipePresetGesturePlan = {
  preset: SwipePreset;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  referenceWidth: number;
  referenceHeight: number;
};

export type InPageSwipeGesturePlan = {
  direction: ScrollDirection;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  referenceWidth: number;
  referenceHeight: number;
};

/**
 * The finger-path fraction of the viewport axis one scroll covers when the caller names no
 * distance. Exported because a backend with no viewport to measure against (the browser) scales its
 * own default step by the ratio to this, and that ratio is only meaningful while both sides read
 * the same number.
 */
export const DEFAULT_SCROLL_AMOUNT = 0.6;
// Scroll gestures never touch the outer 10% of either axis. Modern app windows are edge-to-edge,
// so the viewport includes the system bars: a swipe that starts inside the status bar (5.7% of a
// Pixel 7's height, 6.9% of an iPhone's with a Dynamic Island) pulls the notification shade or
// Notification Center down instead of scrolling. 10% clears both with margin (#1781 A1).
const DEFAULT_EDGE_PADDING_FRACTION = 0.1;
// Bottom bars, tab bars, docks and floating composers sit in the outer ~20% of the screen and take
// the touch a swipe starts on, so the list under them never moves: an iPhone 17 Pro's default
// `scroll down` started at y=721 of 874, inside a 714-770 composer. The swipe keeps its length and
// shifts until its start point is clear of this band, as far as the edge padding allows.
const DEFAULT_SWIPE_START_BAND_FRACTION = 0.2;
// Edge presets stay close to the system gesture boundary without emitting edge coordinates.
const SWIPE_PRESET_EDGE_MARGIN_PX = 8;
// A swipe kept inside a container stays this far off its edges, so the drag never starts on the
// container's boundary row.
const SCROLL_CONTAINER_EDGE_INSET = 8;

export function buildScrollGesturePlan(options: ScrollGestureOptions): ScrollGesturePlan {
  const direction = options.direction;
  const originX = options.referenceOrigin?.x ?? 0;
  const originY = options.referenceOrigin?.y ?? 0;
  const container =
    options.container === undefined
      ? undefined
      : {
          ...options.container,
          x: options.container.x - originX,
          y: options.container.y - originY,
        };
  const vertical = direction === 'up' || direction === 'down';
  const axisLength = vertical ? options.referenceHeight : options.referenceWidth;
  const crossLength = vertical ? options.referenceWidth : options.referenceHeight;
  const requestedAmount = resolveRequestedAmount(options.amount);
  const requestedPixels =
    options.pixels !== undefined
      ? normalizeRequestedPixels(options.pixels)
      : Math.round(axisLength * requestedAmount);
  const edgePadding = scrollEdgePadding(axisLength);
  const maxTravelPixels = Math.max(1, axisLength - edgePadding * 2);
  const travelPixels = Math.max(1, Math.min(requestedPixels, maxTravelPixels));
  const halfTravel = Math.round(travelPixels / 2);
  const axisCenter = Math.round(axisLength / 2);
  const shift = swipeStartShift(
    { axisStart: axisCenter - halfTravel, axisEnd: axisCenter + halfTravel },
    startsAtLaneLow(direction),
    axisLength,
    edgePadding,
  );
  const unclamped = {
    axisStart: axisCenter - halfTravel + shift,
    axisEnd: axisCenter + halfTravel + shift,
    cross: Math.round(crossLength / 2),
  };
  const crossPadding = scrollEdgePadding(crossLength);
  const lane = container
    ? keepSwipeInContainer(unclamped, container, vertical, {
        axis: { min: edgePadding, max: axisLength - edgePadding },
        cross: { min: crossPadding, max: crossLength - crossPadding },
        crossFrame: { min: 0, max: crossLength },
      })
    : unclamped;
  const laneLength = lane.axisEnd - lane.axisStart;
  // Centring rounds an odd span up by one, so only a lane shorter than the travel itself is short.
  const shortened = laneLength < travelPixels;
  const endpoints = laneEndpoints(direction, lane);
  return {
    direction,
    x1: endpoints.x1 + originX,
    y1: endpoints.y1 + originY,
    x2: endpoints.x2 + originX,
    y2: endpoints.y2 + originY,
    referenceWidth: options.referenceWidth,
    referenceHeight: options.referenceHeight,
    amount: options.amount,
    pixels: shortened ? laneLength : travelPixels,
    ...(shortened ? { requestedPixels: travelPixels } : {}),
  };
}

/** `up`/`left` drag from the lane's low end toward its high end; `down`/`right` drag the other way. */
function laneEndpoints(
  direction: ScrollDirection,
  lane: SwipeLane,
): Pick<ScrollGesturePlan, 'x1' | 'y1' | 'x2' | 'y2'> {
  const vertical = direction === 'up' || direction === 'down';
  const low = vertical
    ? { x: lane.cross, y: lane.axisStart }
    : { x: lane.axisStart, y: lane.cross };
  const high = vertical ? { x: lane.cross, y: lane.axisEnd } : { x: lane.axisEnd, y: lane.cross };
  const [start, end] = startsAtLaneLow(direction) ? [low, high] : [high, low];
  return { x1: start.x, y1: start.y, x2: end.x, y2: end.y };
}

function startsAtLaneLow(direction: ScrollDirection): boolean {
  return direction === 'up' || direction === 'left';
}

/**
 * How far the lane moves along its axis so its start point leaves the outer start band, without
 * moving either end into the edge padding. A lane the padding already fills (a saturated scroll) or
 * a lane that already starts clear of the band stays where it is. The Swift runner mirrors this in
 * `runnerSwipeStartShift`.
 */
function swipeStartShift(
  lane: Pick<SwipeLane, 'axisStart' | 'axisEnd'>,
  startsLow: boolean,
  axisLength: number,
  edgePadding: number,
): number {
  const startBand = Math.max(
    edgePadding,
    Math.round(axisLength * DEFAULT_SWIPE_START_BAND_FRACTION),
  );
  if (startsLow) {
    const wanted = Math.max(0, startBand - lane.axisStart);
    return Math.min(wanted, Math.max(0, axisLength - edgePadding - lane.axisEnd));
  }
  const wanted = Math.min(0, axisLength - startBand - lane.axisEnd);
  return Math.max(wanted, Math.min(0, edgePadding - lane.axisStart));
}

type SwipeLane = { axisStart: number; axisEnd: number; cross: number };

type CoordinateRange = { min: number; max: number };

function scrollEdgePadding(length: number): number {
  return Math.max(1, Math.round(length * DEFAULT_EDGE_PADDING_FRACTION));
}

/**
 * Moves a centred swipe lane inside the container's intersection with the padded frame,
 * shortening it only when that intersection is shorter than the lane. The container is half-open,
 * as Android bounds and View hit-testing are, and inset from its edges, so every endpoint lands on
 * a row the container owns. A container the padding leaves nothing of on the scrolled axis keeps
 * the lane the padded frame planned: the safe bounds outrank the container, and the movement read
 * reports the miss as `container-outside-swipe` when nothing else moved.
 */
function keepSwipeInContainer(
  lane: SwipeLane,
  container: Rect,
  vertical: boolean,
  padded: { axis: CoordinateRange; cross: CoordinateRange; crossFrame: CoordinateRange },
): SwipeLane {
  const band = insetContainerRange(
    vertical ? container.y : container.x,
    vertical ? container.height : container.width,
    padded.axis,
  );
  const crossStart = vertical ? container.x : container.y;
  const crossSize = vertical ? container.width : container.height;
  // The padding guards the scrolled axis against system bars. Across it, a rail or chip row that
  // sits wholly in the padding is still the surface asked for, so the swipe runs along it there.
  const crossBand =
    insetContainerRange(crossStart, crossSize, padded.cross) ??
    insetContainerRange(crossStart, crossSize, padded.crossFrame);
  if (!band) return lane;

  // An extremely narrow cross-axis band may have no inset points. Preserve the padded
  // cross coordinate in that case, but still constrain travel on the scrolling axis.
  const cross =
    !crossBand || (lane.cross >= crossBand.min && lane.cross <= crossBand.max)
      ? lane.cross
      : Math.round((crossBand.min + crossBand.max) / 2);
  const length = lane.axisEnd - lane.axisStart;
  if (length >= band.max - band.min) return { axisStart: band.min, axisEnd: band.max, cross };
  const shift =
    lane.axisStart < band.min ? band.min - lane.axisStart : Math.min(0, band.max - lane.axisEnd);
  return { axisStart: lane.axisStart + shift, axisEnd: lane.axisEnd + shift, cross };
}

/** The coordinates of `[start, start + size)` an inset swipe may use inside `padded`, if any. */
function insetContainerRange(
  start: number,
  size: number,
  padded: CoordinateRange,
): CoordinateRange | undefined {
  const min = Math.max(padded.min, Math.ceil(start) + SCROLL_CONTAINER_EDGE_INSET);
  const max = Math.min(padded.max, Math.floor(start + size) - 1 - SCROLL_CONTAINER_EDGE_INSET);
  return max > min ? { min, max } : undefined;
}

/**
 * Validates pre-frame scroll inputs (amount/pixels) the same way buildScrollGesturePlan would,
 * so the daemon throws INVALID_ARGS for bad inputs BEFORE sending the fused runner `scroll`
 * command (previously validation ran between the frame request and the drag). The resolved
 * values are discarded; only their throw-on-invalid behavior is reused.
 */
export function assertScrollGestureInput(options: { amount?: number; pixels?: number }): void {
  resolveRequestedAmount(options.amount);
  if (options.pixels !== undefined) {
    normalizeRequestedPixels(options.pixels);
  }
}

export function buildSwipePresetGesturePlan(
  preset: Exclude<SwipePreset, SplitViewSwipePreset>,
  frame: GestureReferenceFrame,
): SwipePresetGesturePlan {
  if (preset === 'left' || preset === 'right') {
    const plan = buildInPageSwipeGesturePlan(preset, frame);
    return {
      preset,
      x1: plan.x1,
      y1: plan.y1,
      x2: plan.x2,
      y2: plan.y2,
      referenceWidth: plan.referenceWidth,
      referenceHeight: plan.referenceHeight,
    };
  }
  const [startPercent, endPercent] = preset === 'left-edge' ? [99, 15] : [1, 85];
  const start = clampGesturePoint(
    pointFromPercent(frame, startPercent, 50),
    frame,
    SWIPE_PRESET_EDGE_MARGIN_PX,
  );
  const end = clampGesturePoint(
    pointFromPercent(frame, endPercent, 50),
    frame,
    SWIPE_PRESET_EDGE_MARGIN_PX,
  );
  return {
    preset,
    x1: start.x,
    y1: start.y,
    x2: end.x,
    y2: end.y,
    referenceWidth: frame.referenceWidth,
    referenceHeight: frame.referenceHeight,
  };
}

export function gestureDirectionDelta(direction: ScrollDirection, distance: number): GesturePoint {
  switch (direction) {
    case 'up':
      return { x: 0, y: -distance };
    case 'down':
      return { x: 0, y: distance };
    case 'left':
      return { x: -distance, y: 0 };
    case 'right':
      return { x: distance, y: 0 };
  }
}

/** Plans a centered, edge-inset finger motion that remains inside app content. */
export function buildInPageSwipeGesturePlan(
  direction: ScrollDirection,
  frame: GestureReferenceFrame,
): InPageSwipeGesturePlan {
  // These insets avoid system-edge gestures while retaining enough travel for pagers.
  const startPercent = 85;
  const endPercent = 15;
  const centerPercent = 50;
  const forward = direction === 'left' || direction === 'up';
  const startAxisPercent = forward ? startPercent : endPercent;
  const endAxisPercent = forward ? endPercent : startPercent;
  const vertical = direction === 'up' || direction === 'down';
  const start = clampGesturePoint(
    pointFromPercent(
      frame,
      vertical ? centerPercent : startAxisPercent,
      vertical ? startAxisPercent : centerPercent,
    ),
    frame,
    SWIPE_PRESET_EDGE_MARGIN_PX,
  );
  const end = clampGesturePoint(
    pointFromPercent(
      frame,
      vertical ? centerPercent : endAxisPercent,
      vertical ? endAxisPercent : centerPercent,
    ),
    frame,
    SWIPE_PRESET_EDGE_MARGIN_PX,
  );
  return {
    direction,
    x1: start.x,
    y1: start.y,
    x2: end.x,
    y2: end.y,
    referenceWidth: frame.referenceWidth,
    referenceHeight: frame.referenceHeight,
  };
}

export function inferGestureReferenceFrame(
  nodes: Array<Pick<SnapshotNode, 'type' | 'rect'>>,
): GestureReferenceFrame | undefined {
  const viewportRect = inferViewportRect(nodes);
  if (!viewportRect) return undefined;
  return {
    referenceWidth: viewportRect.width,
    referenceHeight: viewportRect.height,
  };
}

function pointFromPercent(
  frame: GestureReferenceFrame,
  xPercent: number,
  yPercent: number,
): GesturePoint {
  const x = Math.trunc((frame.referenceWidth * xPercent) / 100);
  const y = Math.trunc((frame.referenceHeight * yPercent) / 100);
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
  };
}

function clampGesturePoint(
  point: GesturePoint,
  frame: GestureReferenceFrame,
  marginPx: number,
): GesturePoint {
  return {
    x: clampGestureCoordinate(point.x, marginPx, frame.referenceWidth),
    y: clampGestureCoordinate(point.y, marginPx, frame.referenceHeight),
  };
}

export function parseScrollDirection(direction: string): ScrollDirection {
  return SCROLL_DIRECTION_ENUM.parse(direction);
}

function inferViewportRect(nodes: Array<Pick<SnapshotNode, 'type' | 'rect'>>): Rect | undefined {
  const candidate = nodes
    .filter((node) => isViewportRootNode(node) && isValidRect(node.rect))
    .map((node) => node.rect)
    .sort(
      (left, right) =>
        (right?.width ?? 0) * (right?.height ?? 0) - (left?.width ?? 0) * (left?.height ?? 0),
    )[0];
  if (candidate) return candidate;

  const rects = nodes.map((node) => node.rect).filter(isValidRect);
  if (rects.length === 0) return undefined;

  const width = Math.max(...rects.map((rect) => rect.x + rect.width));
  const height = Math.max(...rects.map((rect) => rect.y + rect.height));
  if (width <= 0 || height <= 0) return undefined;
  return { x: 0, y: 0, width, height };
}

function isValidRect(rect: Rect | undefined): rect is Rect {
  return !!rect && rect.width > 0 && rect.height > 0;
}

function resolveRequestedAmount(amount: number | undefined): number {
  if (amount === undefined) return DEFAULT_SCROLL_AMOUNT;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new AppError('INVALID_ARGS', 'scroll amount must be a positive number');
  }
  return amount;
}

function normalizeRequestedPixels(pixels: number): number {
  if (!Number.isFinite(pixels) || pixels <= 0) {
    throw new AppError('INVALID_ARGS', 'scroll pixels must be a positive integer');
  }
  return Math.max(1, Math.round(pixels));
}

export function clampGestureCoordinate(value: number, marginPx: number, size: number): number {
  const min = Math.round(marginPx);
  if (!Number.isFinite(min)) return 0;

  const max = Math.max(min, Math.round(size - marginPx));
  if (!Number.isFinite(max) || !Number.isFinite(value)) return min;

  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * What an on-screen keyboard leaves of the scroll viewport, and what happens when it leaves too
 * little.
 *
 * `buildScrollGesturePlan` centres a directional swipe, so a focused field puts its lower endpoint
 * under the keyboard: the gesture lands on keys, the surface never moves, and the edge loop reads a
 * stuck container (#2499) instead of a refusal. Reducing the reference height BEFORE the planner
 * runs keeps the swipe inside what is visible without touching the planner, so reported travel
 * stays honest. The runner and the Android helper each read their own live keyboard frame; a frame
 * threaded from the daemon would be a snapshot that predates the keyboard.
 *
 * Pure geometry, so the decision is proven against a golden table both this file and the Swift twin
 * (`ScrollViewportPolicy` in apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/
 * RunnerScrollViewportPolicy.swift) assert against, so drift turns CI red without a simulator. The
 * table carries only frames representable in both languages: `CGRect` standardizes a negative
 * extent into a positive height at a moved origin, so a negative `height` is tested here alone.
 */

/** Below this fraction of the viewport, the clipped band cannot hold a reliable swipe. */
export const SCROLL_KEYBOARD_MIN_VISIBLE_FRACTION = 0.15;

/**
 * A fixed allowance kept above the keyboard's top edge, in the frame's own unit (points on iOS,
 * pixels on Android). `keyboard.frame` reports the key plane, not the input accessory or composer
 * bar riding above it, so a swipe that ends exactly at the reported edge can still land on a bar.
 */
export const SCROLL_KEYBOARD_ACCESSORY_ALLOWANCE = 12;

/**
 * The one reason a directional scroll refuses to swipe at all (#2500), with the hint every owner
 * publishes beside it: Android measures the occlusion in this process, and the iOS runner answers
 * with its own runner code that the Apple scroll owner joins to these same details, so a
 * caller branches on `reason` and reads one hint whichever owner refused. Avoidance never dismisses
 * the keyboard: a dismiss drops focus, which breaks a `type`/`scroll`/`type` loop, is not idempotent
 * across platforms, and mutates state session-action provenance does not record. So the hint names
 * the tradeoff instead of paying it.
 */
export const SCROLL_KEYBOARD_OCCLUDES_SURFACE_DETAILS = Object.freeze({
  reason: SCROLL_REASONS.keyboardOccludesSurface.reason,
  hint:
    'The on-screen keyboard covers the surface this scroll would swipe, so it cannot reach it. ' +
    'End editing with a visible dismissal control, or use `keyboard dismiss` on Android. You can also scroll before focusing the field.',
});

export type ScrollKeyboardClip =
  /** No keyboard, or one that does not own this surface: swipe the whole viewport. */
  | { kind: 'unobstructed' }
  /** The viewport trimmed above the keyboard. Report the reduced reference height honestly. */
  | { kind: 'avoided'; viewport: Rect; keyboardMinY: number }
  /**
   * Too little surface left above the keyboard to swipe. Swiping anyway reads as a stuck
   * container to the no-progress fingerprint, so the caller refuses with
   * `scroll_keyboard_occludes_surface` instead.
   */
  | { kind: 'occluded'; keyboardMinY: number; visibleHeight: number };

/** The numbers a refusing owner names about the surface it declined to swipe. */
export type ScrollKeyboardOcclusion = {
  keyboardMinY: number;
  visibleHeight: number;
  viewportHeight: number;
};

/**
 * Clips a scroll viewport to the band above an occluding keyboard.
 *
 * Fails open on an unusable frame: a keyboard the platform cannot measure is not evidence that the
 * surface is blocked, and turning a missing frame into a refusal would refuse every scroll on a
 * device with a broken keyboard query. The floor is the caller's refusal, not this rule.
 */
export function clipScrollViewportAboveKeyboard(
  viewport: Rect,
  keyboard: Rect,
): ScrollKeyboardClip {
  if (!isMeasurableRect(viewport) || !isMeasurableRect(keyboard)) return { kind: 'unobstructed' };
  // A vertical swipe runs along the viewport's centre line, which is the only part of the width the
  // keyboard has to reach to be struck: a 320pt keyboard centred in an 834pt viewport is 38% of the
  // width and sits exactly in the path. A horizontal swipe runs along the OTHER centre line, so
  // clipping it too is early rather than wrong — it only lifts the swipe clear of the keys.
  const swipeCenterX = viewport.x + viewport.width / 2;
  if (swipeCenterX < keyboard.x || swipeCenterX >= keyboard.x + keyboard.width) {
    return { kind: 'unobstructed' };
  }
  const keyboardMinY = keyboard.y;
  if (keyboardMinY >= viewport.y + viewport.height || keyboard.y + keyboard.height <= viewport.y) {
    return { kind: 'unobstructed' };
  }
  const visibleHeight = Math.max(
    0,
    keyboardMinY - SCROLL_KEYBOARD_ACCESSORY_ALLOWANCE - viewport.y,
  );
  if (visibleHeight < SCROLL_KEYBOARD_MIN_VISIBLE_FRACTION * viewport.height) {
    return { kind: 'occluded', keyboardMinY, visibleHeight };
  }
  return {
    kind: 'avoided',
    viewport: { ...viewport, height: visibleHeight },
    keyboardMinY,
  };
}

/**
 * The refusal an owner that measured the keyboard in this process reports. The iOS runner measures
 * in its own coordinate space and answers with its runner code instead; the Apple scroll owner
 * adds the same `SCROLL_KEYBOARD_OCCLUDES_SURFACE_DETAILS` to that error.
 */
export function scrollKeyboardOccludesSurfaceError(
  direction: ScrollDirection,
  occlusion: ScrollKeyboardOcclusion,
): AppError {
  const percent = Math.round(SCROLL_KEYBOARD_MIN_VISIBLE_FRACTION * 100);
  return new AppError(
    'COMMAND_FAILED',
    `scroll ${direction} refused: the keyboard leaves ${occlusion.visibleHeight}px of ${occlusion.viewportHeight}px visible, below the ${percent}% needed for a swipe`,
    {
      keyboardMinY: occlusion.keyboardMinY,
      visibleHeight: occlusion.visibleHeight,
      viewportHeight: occlusion.viewportHeight,
      minVisibleFraction: SCROLL_KEYBOARD_MIN_VISIBLE_FRACTION,
      ...SCROLL_KEYBOARD_OCCLUDES_SURFACE_DETAILS,
    },
  );
}

function isMeasurableRect(rect: Rect): boolean {
  return (
    [rect.x, rect.y, rect.width, rect.height].every((value) => Number.isFinite(value)) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

const PATH_GESTURE_MAX_SAMPLES = 256;

/**
 * Checks an authored path timeline. The Android helper and WebDriver take whole-millisecond offsets,
 * so a fractional offset is refused here instead of failing after dispatch.
 */
export function pathTimeline(
  samples: readonly PointerTrajectorySample[],
  durationMs: number,
): SinglePointerTrajectory['samples'] {
  if (samples.length < 2 || samples.length > PATH_GESTURE_MAX_SAMPLES) {
    throw new AppError(
      'INVALID_ARGS',
      `gesture path requires 2 to ${PATH_GESTURE_MAX_SAMPLES} samples`,
      { sampleCount: samples.length },
    );
  }
  for (const [index, sample] of samples.entries()) {
    const ordered =
      index === 0 ? sample.offsetMs === 0 : sample.offsetMs > samples[index - 1]!.offsetMs;
    if (!ordered || !Number.isInteger(sample.offsetMs)) {
      throw new AppError(
        'INVALID_ARGS',
        'gesture path sample offsets must be whole milliseconds that start at 0 and strictly increase',
        { index, offsetMs: sample.offsetMs },
      );
    }
  }
  if (samples.at(-1)!.offsetMs !== durationMs) {
    throw new AppError('INVALID_ARGS', 'gesture path final sample offset must equal durationMs', {
      durationMs,
      finalOffsetMs: samples.at(-1)!.offsetMs,
    });
  }
  const [first, second, ...rest] = samples;
  return [first!, second!, ...rest];
}

// How an Apple XCTest runner scroll reply becomes the scroll result every caller publishes. The
// bundled Apple owner and the macOS leaf both send scroll commands to the one runner, so the wire
// fields and the reply normalization live beside the scroll plan they are checked against.

type NormalizedScrollOptions = {
  amount?: number;
  pixels?: number;
  durationMs?: number;
  pixelPolicy?: 'planned' | 'constrained-vertical';
};

export function normalizeAppleScrollResultWithResolvedFrame(
  runnerResult: Record<string, unknown>,
  direction: ScrollDirection,
  options?: ScrollExecutionOptions,
  config: { includeDuration?: boolean } = { includeDuration: true },
): Record<string, unknown> {
  const referenceWidth = readFiniteNumber(runnerResult.referenceWidth);
  const referenceHeight = readFiniteNumber(runnerResult.referenceHeight);
  if (referenceWidth === undefined || referenceHeight === undefined) {
    return normalizeAppleScrollResult(runnerResult, { amount: options?.amount });
  }

  // Recompute the plan from the runner's resolved frame so reported pixels match the planned
  // travel (TS keeps buildScrollGesturePlan for Android and recording anyway).
  const plan = buildScrollGesturePlan({
    direction,
    amount: options?.amount,
    pixels: options?.pixels,
    referenceWidth,
    referenceHeight,
  });
  return normalizeAppleScrollResult(runnerResult, {
    amount: options?.amount,
    pixels: plan.pixels,
    pixelPolicy:
      options?.containerRect && (direction === 'up' || direction === 'down')
        ? 'constrained-vertical'
        : 'planned',
    durationMs: config?.includeDuration ? options?.durationMs : undefined,
  });
}

export function scrollRunnerFields(
  options: ScrollExecutionOptions | undefined,
  config: { includeDuration?: boolean; includeReleaseBehavior?: boolean } = {},
): Record<string, number | ScrollReleaseBehavior> {
  return {
    ...(options?.amount !== undefined ? { amount: options.amount } : {}),
    ...(options?.pixels !== undefined ? { pixels: options.pixels } : {}),
    ...(config.includeDuration !== false && options?.durationMs !== undefined
      ? { durationMs: options.durationMs }
      : {}),
    ...(config.includeReleaseBehavior !== false && options?.releaseBehavior !== undefined
      ? { scrollReleaseBehavior: options.releaseBehavior }
      : {}),
  };
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function normalizeAppleScrollResult(
  runnerResult: Record<string, unknown>,
  options?: NormalizedScrollOptions,
): Record<string, unknown> {
  const { x1, y1, x2, y2 } = remapRunnerCoordinates(runnerResult);
  const referenceWidth = readFiniteNumber(runnerResult.referenceWidth);
  const referenceHeight = readFiniteNumber(runnerResult.referenceHeight);
  const horizontalTravel =
    x1 !== undefined && x2 !== undefined ? Math.round(Math.abs(x2 - x1)) : undefined;
  const verticalTravel =
    y1 !== undefined && y2 !== undefined ? Math.round(Math.abs(y2 - y1)) : undefined;
  const travelPixels = selectScrollTravelPixels(options, horizontalTravel, verticalTravel);
  const keyboardMinY = readFiniteNumber(runnerResult.keyboardMinY);

  return {
    ...(x1 !== undefined ? { x1 } : {}),
    ...(y1 !== undefined ? { y1 } : {}),
    ...(x2 !== undefined ? { x2 } : {}),
    ...(y2 !== undefined ? { y2 } : {}),
    ...(referenceWidth !== undefined ? { referenceWidth } : {}),
    ...(referenceHeight !== undefined ? { referenceHeight } : {}),
    // Avoidance evidence (#2500) is reported only when it happened: `referenceHeight` above already
    // names the clipped axis, and a plain `false` here could not tell "no keyboard" apart from a
    // platform that never runs the clip.
    ...(runnerResult.keyboardAvoided === true ? { keyboardAvoided: true } : {}),
    ...(keyboardMinY !== undefined ? { keyboardMinY } : {}),
    ...(options?.amount !== undefined ? { amount: options.amount } : {}),
    ...(travelPixels !== undefined ? { pixels: travelPixels } : {}),
    ...(options?.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
  };
}

function selectScrollTravelPixels(
  options: NormalizedScrollOptions | undefined,
  horizontalTravel: number | undefined,
  verticalTravel: number | undefined,
): number | undefined {
  if (options?.pixelPolicy && options.pixels !== undefined) {
    // Centering an odd span can round it up. Only shorten the reported travel.
    return options.pixelPolicy === 'constrained-vertical' && verticalTravel !== undefined
      ? Math.min(options.pixels, verticalTravel)
      : options.pixels;
  }
  if (horizontalTravel !== undefined && horizontalTravel > 0) return horizontalTravel;
  if (verticalTravel !== undefined && verticalTravel > 0) return verticalTravel;
  return undefined;
}

function remapRunnerCoordinates(runnerResult: Record<string, unknown>): {
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
} {
  const x = readFiniteNumber(runnerResult.x);
  const y = readFiniteNumber(runnerResult.y);
  const x2 = readFiniteNumber(runnerResult.x2);
  const y2 = readFiniteNumber(runnerResult.y2);
  return {
    ...(x !== undefined ? { x1: x } : {}),
    ...(y !== undefined ? { y1: y } : {}),
    ...(x2 !== undefined ? { x2 } : {}),
    ...(y2 !== undefined ? { y2 } : {}),
  };
}
