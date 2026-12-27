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
  let edgePadding = runnerScrollEdgePadding(axisLength)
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

private func runnerScrollEdgePadding(_ length: Double) -> Double {
  max(1, (length * runnerDefaultEdgePaddingFraction).rounded())
}

extension RunnerScrollGesturePlan {
  /// Snapshot boxes are absolute. The drag adds the plan frame's origin at dispatch.
  func insideVerticalContainer(
    _ container: CGRect, avoiding occluders: [CGRect], in frame: CGRect, keyboardClipped: Bool = false
  ) -> RunnerScrollGesturePlan? {
    let box = container.offsetBy(dx: -frame.minX, dy: -frame.minY)
    // Match keepSwipeInContainer's 8pt inset and half-open bounds.
    let inset = 8.0
    let padding = runnerScrollEdgePadding(frame.height)
    let top: Double = max(padding, ceil(box.minY) + inset)
    let bottom: Double = min(frame.height - padding, floor(box.maxY) - 1 - inset)
    let left: Double = max(0, ceil(box.minX) + inset)
    let right: Double = min(frame.width - 1, floor(box.maxX) - 1 - inset)
    guard bottom - top >= 1 else { return keyboardClipped ? nil : self }

    let crossPadding = runnerScrollEdgePadding(frame.width)
    let paddedLeft = max(left, crossPadding)
    let paddedRight: Double = min(right, frame.width - crossPadding)
    let columns: ClosedRange<Double>
    if paddedLeft < paddedRight {
      columns = paddedLeft...paddedRight
    } else {
      columns = left < right ? left...right : x1...x1
    }
    let x = columns.contains(x1) ? x1 : ((columns.lowerBound + columns.upperBound) / 2).rounded()
    let length = min(abs(y2 - y1), bottom - top)
    let down = y1 > y2
    let start = down ? min(bottom, max(y1, top + length)) : max(top, min(y1, bottom - length))
    let covers = occluders.map { $0.offsetBy(dx: -frame.minX, dy: -frame.minY) }
    guard let point = uncoveredScrollStart(
      x: x, y: start, columns: columns,
      rows: down ? (top + 1)...bottom : top...(bottom - 1),
      fullTravel: down ? (top + length)...bottom : top...(bottom - length), covers: covers
    ) else { return nil }
    let end = down ? max(top, point.y - length) : min(bottom, point.y + length)
    return RunnerScrollGesturePlan(
      x1: point.x, y1: point.y, x2: point.x, y2: end,
      travelPixels: min(travelPixels, abs(end - point.y))
    )
  }
}

// Only the touch-down must be uncovered. A bar can stay under the rest of the drag.
private func uncoveredScrollStart(
  x: Double, y: Double, columns: ClosedRange<Double>, rows: ClosedRange<Double>,
  fullTravel: ClosedRange<Double>, covers: [CGRect]
) -> CGPoint? {
  let preferred = CGPoint(x: x, y: y)
  guard covers.contains(where: { $0.contains(preferred) }) else { return preferred }

  // The available columns only change when a cover starts or ends.
  let ordered = covers.sorted { $0.minX < $1.minX }
  let edges: [Double] = covers.flatMap { [ceil($0.minY) - 1, floor($0.maxY) + 1] }
  let candidates = edges.filter { rows.contains($0) }.sorted { a, b in
    if fullTravel.contains(a) != fullTravel.contains(b) { return fullTravel.contains(a) }
    return abs(a - y) < abs(b - y)
  }
  for row in [y] + candidates {
    var left = columns.lowerBound
    for cover in ordered where cover.minY <= row && row <= cover.maxY {
      if cover.minX > left { break }
      left = max(left, floor(cover.maxX) + 1)
    }
    if left <= columns.upperBound {
      let center = CGPoint(x: x, y: row)
      return covers.contains(where: { $0.contains(center) }) ? CGPoint(x: left, y: row) : center
    }
  }
  return nil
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
