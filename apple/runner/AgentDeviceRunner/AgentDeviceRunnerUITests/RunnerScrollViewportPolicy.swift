import XCTest
import AgentDeviceSnapshotPresentation

// The scroll viewport rule the runner shares with the TS runtime (#2500).
//
// RULE: a directional scroll centres its swipe, so a focused field puts the swipe's lower endpoint
// under the keyboard — the gesture lands on keys, the surface never moves, and the edge loop reads a
// stuck container (#2499) rather than a refusal. Clipping the viewport to the band above the
// keyboard BEFORE the gesture planner runs keeps the swipe in what is visible, and when that band is
// too thin to hold one the rule REFUSES instead of handing back the full frame: a keyboard-struck
// swipe and a tiny clipped swipe both read as "stuck", so failing open is what hides the failure.
//
// The pure rule below is geometry on purpose — no XCUIApplication — so its exact decision is proven
// against the golden table shared with its TS twin, `clipScrollViewportAboveKeyboard` in
// packages/contracts/src/scroll-gesture.ts, asserted in that file's test and in
// UnitTests/RunnerTests+ScrollViewportPolicyTests.swift. The table carries only frames
// representable in both languages: `CGRect` standardizes a negative extent into a positive height
// at a moved origin, so a negative `height` is tested on the TS side alone.
//
// The `extension RunnerTests` below is the one impure caller: it reads the runner's own live keyboard
// frame, because a frame threaded from the daemon would predate the keyboard.

/** What an on-screen keyboard leaves of a scroll viewport. */
enum RunnerScrollKeyboardClip: Equatable {
  /** No keyboard, or one that does not own this surface: swipe the whole viewport. */
  case unobstructed
  /** The viewport trimmed above the keyboard. Report the reduced reference height honestly. */
  case avoided(frame: CGRect, keyboardMinY: Double)
  /** Too little surface left to swipe. The caller refuses; it never swipes under the keys. */
  case occluded(keyboardMinY: Double, visibleHeight: Double)
}

/** Where one directional scroll may place its swipe, once the keyboard has taken its share. */
enum RunnerScrollViewport {
  case swipe(planFrame: CGRect, keyboardMinY: Double?)
  /** Nothing to swipe. The caller answers `occlusionRunnerCode` and performs no gesture. */
  case occluded(keyboardMinY: Double, visibleHeight: Double)
}

/// The gesture one directional scroll dispatches, built from a resolved viewport in one place so the
/// band the plan was made inside and the frame its coordinates rotate against cannot be swapped.
struct ScrollGestureDispatch {
  var screenPoints: RunnerTests.DragPoints {
    RunnerTests.DragPoints(
      x: planFrame.minX + plan.x1, y: planFrame.minY + plan.y1,
      x2: planFrame.minX + plan.x2, y2: planFrame.minY + plan.y2
    )
  }

  let plan: RunnerScrollGesturePlan
  let planFrame: CGRect
  let keyboardMinY: Double?
}

/** What a resolved viewport turns into for the command: a gesture, or the reason there is none. */
enum ScrollGestureOutcome {
  case gesture(ScrollGestureDispatch)
  case unusableFrame
  case unusablePlan
  case occluded(keyboardMinY: Double, visibleHeight: Double)
}

extension ScrollGestureDispatch {
  /// Reports the gesture against the band its plan ran inside, beside the keyboard evidence. The
  /// synthesis frame stays the full viewport so the coordinates rotate correctly, which leaves the
  /// payload measured against an axis the caller never planned on: `pixels` are a fraction of the
  /// band, so the band is what `referenceWidth` and `referenceHeight` have to name.
  func attachingEvidence(to response: Response) -> Response {
    guard response.ok else { return response }
    var payload = response.data ?? DataPayload()
    payload.referenceWidth = Double(planFrame.width)
    payload.referenceHeight = Double(planFrame.height)
    guard let keyboardMinY else {
      return Response(ok: response.ok, data: payload, error: response.error)
    }
    payload.keyboardAvoided = true
    payload.keyboardMinY = keyboardMinY
    return Response(ok: response.ok, data: payload, error: response.error)
  }
}

extension RunnerScrollViewport {
  /// Plans the swipe inside the band the keyboard left and keeps the viewport as the coordinate basis,
  /// so a clip shortens the travel without moving the gesture's lane.
  func gestureDispatch(
    direction: RunnerScrollDirection,
    amount: Double?,
    pixels: Double?,
    container: CGRect?,
    startOccluders: [CGRect]
  ) -> ScrollGestureOutcome {
    switch self {
    case .occluded(let keyboardMinY, let visibleHeight):
      return .occluded(keyboardMinY: keyboardMinY, visibleHeight: visibleHeight)
    case .swipe(let planFrame, let keyboardMinY):
      guard ScrollViewportPolicy.isUsable(planFrame) else {
        return .unusableFrame
      }
      guard var plan = runnerScrollGesturePlan(
        direction: direction,
        amount: amount,
        pixels: pixels,
        referenceWidth: planFrame.width,
        referenceHeight: planFrame.height
      ) else {
        return .unusablePlan
      }
      if direction.isVertical, let container {
        guard let constrained = plan.insideVerticalContainer(
          container, avoiding: startOccluders, in: planFrame, keyboardClipped: keyboardMinY != nil
        ) else {
          if let keyboardMinY, container.maxY > planFrame.maxY {
            return .occluded(keyboardMinY: keyboardMinY, visibleHeight: container.intersection(planFrame).height)
          }
          return .unusableFrame
        }
        plan = constrained
      }
      return .gesture(
        ScrollGestureDispatch(
          plan: plan,
          planFrame: planFrame,
          keyboardMinY: keyboardMinY
        )
      )
    }
  }
}

enum ScrollViewportPolicy {
  /** Below this fraction of the viewport, the clipped band cannot hold a reliable swipe. */
  static let minVisibleFraction: Double = 0.15
  /**
   * A fixed allowance kept above the keyboard's top edge, in points. `keyboard.frame` reports the
   * key plane, not the input accessory or composer bar riding above it, so a swipe ending exactly
   * at the reported edge can still land on a bar.
   */
  static let accessoryAllowance: Double = 12

  /// The runner's own wire vocabulary, not a shared policy constant: the host keeps it
  /// `COMMAND_FAILED` and reads it back from `details.runnerErrorCode`.
  static let occlusionRunnerCode = RunnerTests.RunnerWireErrorCode.scrollKeyboardOccludesSurface

  /// Clips a scroll viewport to the band above an occluding keyboard, failing open on a frame the
  /// runner cannot measure: a missing keyboard query is not evidence that the surface is blocked.
  static func clip(viewport: CGRect, keyboard: CGRect, swipe: ScrollGestureDispatch? = nil) -> RunnerScrollKeyboardClip {
    guard isUsable(viewport), isUsable(keyboard) else {
      return .unobstructed
    }
    // A floating keyboard can miss the centre and still cover an offset lane or a horizontal drag.
    let points = swipe?.screenPoints
    let x = points?.x ?? viewport.midX
    let endX = points?.x2 ?? x
    if max(x, endX) < keyboard.minX || min(x, endX) >= keyboard.maxX {
      return .unobstructed
    }
    if let points, x != endX,
      (viewport.midX < keyboard.minX || viewport.midX >= keyboard.maxX),
      (points.y < keyboard.minY || points.y >= keyboard.maxY) {
      return .unobstructed
    }
    let keyboardMinY = keyboard.minY
    if keyboardMinY >= viewport.maxY || keyboard.maxY <= viewport.minY {
      return .unobstructed
    }
    let visibleHeight = max(0, keyboardMinY - accessoryAllowance - viewport.minY)
    if visibleHeight < minVisibleFraction * viewport.height {
      return .occluded(keyboardMinY: keyboardMinY, visibleHeight: visibleHeight)
    }
    return .avoided(
      frame: CGRect(
        x: viewport.minX,
        y: viewport.minY,
        width: viewport.width,
        height: visibleHeight
      ),
      keyboardMinY: keyboardMinY
    )
  }

  /// Splits a clip verdict into the two frames a dispatch needs. The gesture planner runs inside the
  /// clipped band; the coordinate rotation keeps the frame the viewport was resolved against, because
  /// the rotation basis is a property of the screen, not of what the keyboard left free.
  static func frames(referenceFrame: CGRect, clip: RunnerScrollKeyboardClip) -> RunnerScrollViewport {
    switch clip {
    case .unobstructed:
      return .swipe(planFrame: referenceFrame, keyboardMinY: nil)
    case .avoided(let frame, let keyboardMinY):
      return .swipe(planFrame: frame, keyboardMinY: keyboardMinY)
    case .occluded(let keyboardMinY, let visibleHeight):
      return .occluded(keyboardMinY: keyboardMinY, visibleHeight: visibleHeight)
    }
  }

  fileprivate static func isUsable(_ rect: CGRect) -> Bool {
    return [rect.minX, rect.minY, rect.maxX, rect.maxY, rect.width, rect.height].allSatisfy(\.isFinite)
      && rect.width > 0 && rect.height > 0
  }
}

extension RunnerTests {
  /// Resolves the frame one directional scroll places its swipe in, and what the keyboard leaves of
  /// it. Never dismisses: a dismiss drops focus, breaks a `type`/`scroll`/`type` loop, and mutates
  /// state session-action provenance does not record, so `keyboard dismiss` stays an explicit
  /// command and this path only ever reduces the space it swipes in.
  func resolvedScrollViewport(
    app: XCUIApplication,
    context: SynthesizedCoordinateContext,
    plannedSwipe: (CGRect) -> ScrollGestureDispatch?
  ) throws -> RunnerScrollViewport {
#if os(iOS)
    // Every scroll reports its decision, including the two ways it avoids reading the keyboard at
    // all: unavailable accessibility health, and a probe that finds no keyboard.
    guard context.allowsKeyboardProbe else {
      logScrollViewport(decision: "probeSkipped", keyboardMinY: nil, swipeHeight: context.geometry.windowOnScreen.rect.height, context: context)
      return ScrollViewportPolicy.frames(referenceFrame: context.geometry.windowOnScreen.rect, clip: .unobstructed)
    }
    guard let keyboardFrame = visibleKeyboardFrame(app: app) else {
      logScrollViewport(decision: "noKeyboard", keyboardMinY: nil, swipeHeight: context.geometry.windowOnScreen.rect.height, context: context)
      return ScrollViewportPolicy.frames(referenceFrame: context.geometry.windowOnScreen.rect, clip: .unobstructed)
    }
    let frame = context.geometry.windowOnScreen.rect
    let clip = ScrollViewportPolicy.clip(viewport: frame, keyboard: keyboardFrame, swipe: plannedSwipe(frame))
    switch clip {
    case .unobstructed:
      logScrollViewport(decision: "unobstructed", keyboardMinY: nil, swipeHeight: context.geometry.windowOnScreen.rect.height, context: context)
    case .avoided(let frame, let keyboardMinY):
      logScrollViewport(
        decision: "avoided",
        keyboardMinY: keyboardMinY,
        swipeHeight: frame.height,
        context: context
      )
    case .occluded(let keyboardMinY, let visibleHeight):
      logScrollViewport(
        decision: "occluded",
        keyboardMinY: keyboardMinY,
        swipeHeight: visibleHeight,
        context: context
      )
    }
    return ScrollViewportPolicy.frames(referenceFrame: context.geometry.windowOnScreen.rect, clip: clip)
#else
    let fallbackFrame = try resolvedTouchReferenceFrame(app: app)
    return ScrollViewportPolicy.frames(referenceFrame: fallbackFrame, clip: .unobstructed)
#endif
  }

#if os(iOS)
  /// The #2500 diagnostic for a scroll that reports no travel: whether the swipe was clipped, and
  /// whether the keyboard probe was even permitted. `axHealth` is the first thing to read, because
  /// a health that skips the probe looks exactly like a keyboard that was never found.
  private func logScrollViewport(
    decision: String,
    keyboardMinY: Double?,
    swipeHeight: Double,
    context: SynthesizedCoordinateContext
  ) {
    NSLog(
      "AGENT_DEVICE_RUNNER_SCROLL_VIEWPORT kind=scroll axHealth=%@ decision=%@ keyboardMinY=%@ swipeHeight=%.1f",
      context.accessibilityHealth.rawValue,
      decision,
      keyboardMinY.map { String(format: "%.1f", $0) } ?? "none",
      swipeHeight
    )
  }
#endif
}
