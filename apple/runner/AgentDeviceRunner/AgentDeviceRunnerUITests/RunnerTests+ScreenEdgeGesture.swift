import XCTest
import AgentDeviceSnapshotPresentation

/// The plan value for a contact that starts as a screen-edge touch. Mirrors
/// `GestureContactOrigin` in packages/contracts/src/gesture-plan-types.ts.
let runnerScreenEdgeContactOrigin = "screen-edge"

extension RunnerTests {
#if os(iOS) && targetEnvironment(simulator)
  /// Dispatches a screen-edge plan as one HID touch with the digitizer edge mask. XCTest
  /// synthesized touches never carry that mask, so UIKit edge recognizers ignore them.
  @MainActor
  func screenEdgePlannedGesture(
    app: XCUIApplication,
    plan: RunnerGesturePlan
  ) throws -> RunnerInteractionOutcome {
    switch try dispatchScreenEdgeTouch(app: app, plan: plan) {
    case .sent:
      return .performed
    case .notSent(let message, let hint), .interrupted(let message, let hint):
      return .unsupported(message: message, hint: hint)
    }
  }

  /// The edge touch and whether it reached the device: every refusal before touch-down is `.notSent`.
  @MainActor
  private func dispatchScreenEdgeTouch(app: XCUIApplication, plan: RunnerGesturePlan) throws -> TouchDispatch {
    switch try prepareScreenEdgeTouch(app: app, plan: plan) {
    case .ready(let dispatch): return try dispatch()
    case .notSent(let message, let hint): return .notSent(message: message, hint: hint)
    }
  }

  /// Resolves an edge touch up to its contact: the plan's samples, the display, and its touchscreen
  /// sender. The returned dispatch runs only the contact.
  @MainActor
  private func prepareScreenEdgeTouch(app: XCUIApplication, plan: RunnerGesturePlan) throws -> PreparedTouch {
    // The coordinate context books a foldable's lit-panel window and keeps its typed refusal.
    let planned: NativePlannedGesture
    switch try nativePlannedGesture(app: app, plan: plan, gesture: "edge swipe") {
    case .resolved(let resolved): planned = resolved
    case .refused(let outcome): return PreparedTouch(notSent: outcome)
    }
    guard let samples = planned.pointerSamples.first else {
      return PreparedTouch(notSent: Self.unmeasuredSoleDisplayOutcome(gesture: "edge swipe"))
    }
    let hint = Self.simulatorHIDRefusalHint
    var failure: NSString?
    var routedScreen: AnyObject?
    guard let touch = RunnerSimulatorTouch.prepare(
      application: app,
      resolvedWindow: planned.context.dispatchWindow,
      screen: &routedScreen,
      failure: &failure
    ) else {
      return .notSent(message: (failure as String?) ?? "the edge touch could not be prepared", hint: hint)
    }
    guard let portraitSize = simulatorTouchDisplayPortraitSize(
      routedScreen: routedScreen,
      interfaceOrientation: planned.orientation,
      fallbackPortraitSize: planned.fallbackDisplayPortraitSize
    ) else {
      // A routed window's own screen refused to measure itself: naming the sole screen here would
      // point at a display the touch was never going to use.
      return PreparedTouch(
        notSent: planned.context.dispatchWindow == nil
          ? Self.unmeasuredSoleDisplayOutcome(gesture: "edge swipe")
          : Self.unmeasuredRoutedDisplayOutcome(gesture: "edge swipe")
      )
    }
    return .ready {
      var touchDown: ObjCBool = false
      guard let message = touch.dispatch(samples: samples, screenSize: portraitSize, touchDown: &touchDown) else {
        return .sent
      }
      return touchDown.boolValue
        ? .interrupted(message: message, hint: hint)
        : .notSent(message: message, hint: hint)
    }
  }

  /// The left-edge back swipe at `backSwipeEndpoints`, as one edge-masked touch, resolved up to its
  /// contact.
  @MainActor
  func prepareScreenEdgeBackSwipe(app: XCUIApplication, surface: CGRect) throws -> PreparedTouch {
    let (start, end) = Self.backSwipeEndpoints(in: surface)
    return try prepareScreenEdgeTouch(app: app, plan: Self.backFlingPlan(
      from: start,
      to: end,
      durationMs: Self.backSwipeDurationMs,
      across: surface,
      contactOrigin: runnerScreenEdgeContactOrigin
    ))
  }

  /// The portrait size of the display the contact will dispatch on: the request's lit panel on a
  /// foldable, whose sides swap with the window's turn; else the size of the screen the touch sender
  /// was chosen on, which the resolver answers; else the sole screen, as the resolver would. It never
  /// substitutes another display's size for the routed one, so a host with an attached display cannot
  /// normalize a phone tap against the wrong box.
  ///
  /// The routed box answers a portrait turn only. A turned turn rotates its point against a panel
  /// basis first (`digitizerGeometry`), and that basis needs the sole screen; a turned gesture whose
  /// panel basis the host cannot give must keep refusing, because normalizing an unrotated point by
  /// the routed portrait box would swap its axes and land the contact elsewhere. When
  /// `digitizerGeometry` fell back to the admitted window on a turned single-screen gesture,
  /// `fallbackPortraitSize` supplies that window's portrait box so HID normalization divides by the
  /// same box rotation used.
  @MainActor
  func simulatorTouchDisplayPortraitSize(
    routedScreen: AnyObject? = nil,
    interfaceOrientation: Int,
    fallbackPortraitSize: CGSize? = nil
  ) -> CGSize? {
    if let panel = requestLitPanel {
      return CGSize(width: min(panel.widthPt, panel.heightPt), height: max(panel.widthPt, panel.heightPt))
    }
    if let routedScreen, interfaceOrientation == RunnerInterfaceOrientation.portrait {
      let size = RunnerScreenPortraitSize(routedScreen)
      return size.width > 0 && size.height > 0 ? size : nil
    }
    if let size = fallbackPortraitSize,
       size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 {
      return size
    }
    return soleDisplayPortraitSize()
  }
#endif
}
