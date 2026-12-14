import XCTest

// Swift port of buildScrollGesturePlan from packages/contracts/src/scroll-gesture.ts.
//
// This is a deliberate two-place invariant: the daemon keeps the TS implementation (for Android,
// recording, and reported-pixels), and the runner places the gesture with this Swift copy. Both
// ports are asserted against the same table, contracts/fixtures/scroll-gesture.json (gated
// XCTest in UnitTests/RunnerTests+ScrollGestureTests.swift, vitest twin
// packages/contracts/src/scroll-gesture.test.ts) — if you change the math in either language,
// update the other and the table.
//
// All inputs here are positive (reference dims, travel, center), so Swift's `.rounded()`
// (half away from zero) matches JS `Math.round` (half up) on every value computed below.

struct RunnerScrollGesturePlan {
  let x1: Double
  let y1: Double
  let x2: Double
  let y2: Double
  let travelPixels: Double
}

enum RunnerScrollDirection: String {
  case up
  case down
  case left
  case right

  var isVertical: Bool {
    self == .up || self == .down
  }
}

private let runnerDefaultScrollAmount = 0.6
private let runnerDefaultIosScrollAmount = 0.65
private let runnerDefaultIosScrollDurationMs = 400.0
let runnerDefaultDragDurationMs = 250.0
// The platform scroll defaults and planner constants are pinned by
// contracts/fixtures/scroll-gesture.json (`constants`). Scroll gestures stay out of the outer 10%
// of each axis so a saturated scroll never touches down inside the status bar / Dynamic Island band
// (#1781 A1).
private let runnerDefaultEdgePaddingFraction = 0.1
// Bottom bars, tab bars, docks and floating composers sit in the outer ~20% of the screen and take
// the touch a swipe starts on, so the list under them never moves. The swipe keeps its length and
// shifts until its start point is clear of that band, as far as the edge padding allows.
private let runnerDefaultSwipeStartBandFraction = 0.2

func runnerScrollGesturePlan(
  direction: RunnerScrollDirection,
  amount: Double?,
  pixels: Double?,
  referenceWidth: Double,
  referenceHeight: Double
) -> RunnerScrollGesturePlan? {
  // Mirror the TS INVALID_ARGS contract: non-positive or non-finite amount/pixels are rejected
  // rather than clamped into a journaled 1px scroll. The daemon validates before sending, so
  // this only triggers for non-daemon wire clients.
  if let amount, !(amount.isFinite && amount > 0) { return nil }
  if let pixels, !(pixels.isFinite && pixels > 0) { return nil }
  let axisLength = direction.isVertical ? referenceHeight : referenceWidth
  let requestedAmount = amount ?? runnerDefaultScrollAmount
  let requestedPixels: Double =
    pixels.map { max(1, $0.rounded()) } ?? (axisLength * requestedAmount).rounded()
  let edgePadding = max(1, (axisLength * runnerDefaultEdgePaddingFraction).rounded())
  let maxTravelPixels = max(1, axisLength - edgePadding * 2)
  let travelPixels = max(1, min(requestedPixels, maxTravelPixels))
  let halfTravel = (travelPixels / 2).rounded()
  let centerX = (referenceWidth / 2).rounded()
  let centerY = (referenceHeight / 2).rounded()
  let axisCenter = direction.isVertical ? centerY : centerX
  // `up`/`left` start at the low end of the lane; `down`/`right` start at the high end.
  let startsLow = direction == .up || direction == .left
  let shift = runnerSwipeStartShift(
    low: axisCenter - halfTravel,
    high: axisCenter + halfTravel,
    startsLow: startsLow,
    axisLength: axisLength,
    edgePadding: edgePadding
  )
  let low = axisCenter - halfTravel + shift
  let high = axisCenter + halfTravel + shift
  let (start, end) = startsLow ? (low, high) : (high, low)

  if direction.isVertical {
    return RunnerScrollGesturePlan(x1: centerX, y1: start, x2: centerX, y2: end, travelPixels: travelPixels)
  }
  return RunnerScrollGesturePlan(x1: start, y1: centerY, x2: end, y2: centerY, travelPixels: travelPixels)
}

// Moves the lane along its axis until its start point leaves the outer start band, without moving
// either end into the edge padding. A lane the padding already fills (a saturated scroll) or a lane
// that already starts clear of the band stays where it is. Mirrors `swipeStartShift` in
// packages/contracts/src/scroll-gesture.ts.
private func runnerSwipeStartShift(
  low: Double,
  high: Double,
  startsLow: Bool,
  axisLength: Double,
  edgePadding: Double
) -> Double {
  let startBand = max(edgePadding, (axisLength * runnerDefaultSwipeStartBandFraction).rounded())
  if startsLow {
    let wanted = max(0, startBand - low)
    return min(wanted, max(0, axisLength - edgePadding - high))
  }
  let wanted = min(0, axisLength - startBand - high)
  return max(wanted, min(0, edgePadding - low))
}

struct RunnerDragCommandDefaults {
  let scrollAmount: Double?
  let durationMs: Double
}

func runnerDragCommandDefaults(_ command: Command) -> RunnerDragCommandDefaults {
  if command.command == .scroll {
    return RunnerDragCommandDefaults(
      scrollAmount: command.pixels == nil ? (command.amount ?? runnerDefaultIosScrollAmount) : command.amount,
      durationMs: command.durationMs ?? runnerDefaultIosScrollDurationMs
    )
  }
  return RunnerDragCommandDefaults(
    scrollAmount: nil,
    durationMs: command.durationMs ?? runnerDefaultDragDurationMs
  )
}
