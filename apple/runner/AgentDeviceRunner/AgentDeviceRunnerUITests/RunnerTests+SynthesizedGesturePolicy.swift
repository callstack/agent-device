import XCTest
import AgentDeviceSnapshotPresentation

// Runner-local context for AX-free/private synthesized iOS gestures.
//
// This module is intentionally separate from the TS interaction guarantee matrix:
// ADR 0011 models element-targeting guarantees, while this module models command
// paths that must keep scroll/drag/sequence usable when XCTest AX is unhealthy.
// A synthesized gesture that fails refuses; no XCTest coordinate gesture replaces it.

enum RunnerAccessibilityHealth: String, Equatable {
  case unknown
  case healthy
  case unavailable
}

/// Where a synthesized gesture's window frame came from, which decides both where its records
/// route and what the frame proves about the app's tree.
enum SynthesizedWindowSource {
  /// This call's windows query named the window. One that fills an iPhone's only screen is on that
  /// screen's display, so its records route to the screen and dispatch skips re-reading the window's
  /// frame and screen, two XCTest round trips per gesture.
  case resolved(XCUIElement, fillsSoleScreen: Bool)
  /// This call's windows query answered no window and the sole-screen route supplied the frame, so
  /// XCTest cannot anchor a coordinate on the app's tree.
  case soleScreen
  /// The call skipped the windows query because a sole-screen iPhone's screen is its window, so
  /// nothing proves whether the tree answers.
  case deferred
}

struct SynthesizedCoordinateContext {
  let geometry: SurfaceGeometry
  let windowSource: SynthesizedWindowSource
  let accessibilityHealth: RunnerAccessibilityHealth

  /// The window this call's windows query named, or nil when it named none or did not run.
  var resolvedWindow: XCUIElement? {
    guard case .resolved(let window, _) = windowSource else { return nil }
    return window
  }

  /// This call's windows query ran and answered no window.
  var treeUnreadable: Bool {
    guard case .soleScreen = windowSource else { return false }
    return true
  }

  /// The window a synthesized record routes by, or nil for the sole-screen route.
  var dispatchWindow: XCUIElement? {
    guard case .resolved(let window, fillsSoleScreen: false) = windowSource else { return nil }
    return window
  }

  /// The keyboard probe is not free — `visibleKeyboardFrame` resolves `app.keyboards.firstMatch`
  /// with a live AX fetch — so `.unavailable` skips it: there the fetch is known not to answer,
  /// and a gesture that needs the frame fails open on a missing one. `.unknown` still probes;
  /// skipping it there left the first scroll of a session swiping under the keys.
  var allowsKeyboardProbe: Bool {
    accessibilityHealth != .unavailable
  }
}

/// Whether a coordinate tap may run the optional pre-tap XCTest text-input witness probe.
///
/// Without matching snapshot evidence, SpringBoard targets (raw coordinate taps over a Screen Time
/// Shield, notification banner, Home Screen, Control Center, or blocking system modal) skip the
/// probe so crawling `springboard.descendants` on physical iOS cannot exceed the 30s main-thread
/// execution watchdog. When a SpringBoard snapshot carries matching evidence for a text input at
/// the tap point (for example, a system search field), probing still runs so bare `type` keeps its
/// hardware-keyboard witness.
func shouldProbeCoordinateTapTextInput(
  xCTestChannelPenalized: Bool,
  evidence: CoordinateTapTextInputEvidence?,
  point: CGPoint?,
  targetBundleId: String?
) -> Bool {
  if xCTestChannelPenalized { return false }
  guard let evidence, let point, point.x.isFinite, point.y.isFinite,
    !evidence.targetBundleId.isEmpty, evidence.targetBundleId == targetBundleId,
    evidence.point.x == point.x, evidence.point.y == point.y
  else { return targetBundleId != RunnerTests.springboardBundleId }
  for input in evidence.textInputRects {
    let rect = CGRect(x: input.x, y: input.y, width: input.width, height: input.height)
    guard SnapshotGeometry.isPositiveFinite(rect) else { return true }
    if isCoordinateTextInputCandidate(enabled: true, frame: rect, point: point) { return true }
  }
  return false
}

/// The synthesized gesture a `sequence` step runs. A synthesized `tap` step is a standalone
/// coordinate tap. On iOS a `longPress` step is a standalone long press, which is always synthesized.
enum SynthesizedSequenceStepKind: Equatable {
  case tap
  case longPress
}

func synthesizedKind(forSequenceStep step: SequenceStep) -> SynthesizedSequenceStepKind? {
  switch step.kind {
  case "tap":
    return step.synthesized == true ? .tap : nil
#if os(iOS)
  case "longPress":
    return .longPress
#endif
  default:
    return nil
  }
}

/// A synthesized gesture's result for its call site.
enum SynthesizedGestureAttempt {
  case performed(timing: (gestureStartUptimeMs: Double, gestureEndUptimeMs: Double))
  /// Synthesis refused before anything was sent. `refusal` is the producer's `.unsupported` or
  /// `.notDispatched` outcome, never `.performed`. A failure after the events or HID contact were
  /// handed off throws `RunnerGestureOutcomeUnknown` instead. No XCTest coordinate gesture replaces
  /// a refusal: both routes run through the same testmanagerd event synthesis, and the XCTest route
  /// ends the runner test on a tree it cannot read.
  case refused(
    timing: (gestureStartUptimeMs: Double, gestureEndUptimeMs: Double),
    refusal: RunnerInteractionOutcome
  )
}

extension RunnerTests {
  @MainActor
  func synthesizedSequenceCoordinateContext(
    steps: [SequenceStep],
    app: XCUIApplication
  ) throws -> SynthesizedCoordinateContext? {
    guard steps.lazy.contains(where: { synthesizedKind(forSequenceStep: $0) != nil }) else {
      return nil
    }
    return try synthesizedCoordinateContext(app: app)
  }

  @MainActor
  func performSynthesizedTapGesture(
    app: XCUIApplication,
    x: Double,
    y: Double,
    context: SynthesizedCoordinateContext? = nil
  ) throws -> SynthesizedGestureAttempt {
    let context = try context ?? synthesizedCoordinateContext(app: app)
    return try performSynthesizedGesture {
      try synthesizedTapAt(app: app, x: x, y: y, context: context)
    }
  }

  @MainActor
  func performSynthesizedGesture(
    _ synthesize: () throws -> RunnerInteractionOutcome?
  ) throws -> SynthesizedGestureAttempt {
    var outcome: RunnerInteractionOutcome?
    let timing: (gestureStartUptimeMs: Double, gestureEndUptimeMs: Double)
    let gestureStartUptimeMs = currentUptimeMs()
    do {
      timing = try measureGesture { outcome = try synthesize() }
    } catch let refusal as RunnerUnsupportedOperationRefusal where refusal.kind == .gestureNotSent {
      return .refused(
        timing: (gestureStartUptimeMs, currentUptimeMs()),
        refusal: .unsupported(message: refusal.message, hint: refusal.hint)
      )
    }
    guard let outcome else {
      return .refused(
        timing: timing,
        refusal: .unsupported(message: "synthesized gesture deadline expired before dispatch", hint: nil)
      )
    }
    if case .performed = outcome { return .performed(timing: timing) }
    return .refused(timing: timing, refusal: outcome)
  }
}

extension SynthesizedCoordinateContext {
  /// Nil when the window has no finite, non-empty box.
  init?(
    validating geometry: SurfaceGeometry,
    windowSource: SynthesizedWindowSource,
    accessibilityHealth: RunnerAccessibilityHealth
  ) {
    guard SnapshotGeometry.isPositiveFinite(geometry.windowOnScreen.rect) else { return nil }
    self.init(geometry: geometry, windowSource: windowSource, accessibilityHealth: accessibilityHealth)
  }
}
