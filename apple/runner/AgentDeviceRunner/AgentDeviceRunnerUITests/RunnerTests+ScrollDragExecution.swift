import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  func invalidScrollDirectionResponse(commandName: String) -> Response {
    Response(
      ok: false,
      error: ErrorPayload(
        code: RunnerWireErrorCode.invalidArgs,
        message: "\(commandName) requires direction up|down|left|right"
      )
    )
  }

  func scrollDurationIsValid(_ durationMs: Double?) -> Bool {
    guard let durationMs else { return true }
    return durationMs.isFinite && durationMs >= 0 && durationMs <= 10000
  }

  func invalidScrollDurationResponse(commandName: String) -> Response {
    return Response(
      ok: false,
      error: ErrorPayload(
        code: RunnerWireErrorCode.invalidArgs,
        message: "\(commandName) durationMs must be between 0 and 10000"
      )
    )
  }

  @MainActor
  func executeScrollDragGesture(
    activeApp: XCUIApplication,
    gesture: ScrollGestureDispatch,
    durationMs: Double,
    message: String,
    context: SynthesizedCoordinateContext,
    releaseBehavior: ScrollReleaseBehavior?
  ) throws -> Response {
    let points = gesture.screenPoints
#if os(iOS)
    // The viewport already accounted for the keyboard, container, and overlapping controls.
    return try dispatchSynthesizedDrag(
      activeApp: activeApp,
      plan: SynthesizedDragPlan(points: points, context: context),
      durationMs: durationMs,
      message: message,
      profile: scrollDragProfile(releaseBehavior: releaseBehavior),
      allowSimulatorScroll: releaseBehavior == .controlled && points.y2 < points.y
    )
#else
    return try executeDragGesture(
      activeApp: activeApp,
      x: points.x,
      y: points.y,
      x2: points.x2,
      y2: points.y2,
      durationMs: durationMs,
      message: message
    )
#endif
  }

  /// Shared coordinate drag execution. On iOS, callers that pass `synthesizedProfile` take the
  /// synthesized lane with that profile, and a failed synthesis refuses; the rest perform an XCTest
  /// coordinate drag. Off iOS no synthesized lane exists, so every caller performs the XCTest
  /// coordinate drag, with the profile only choosing its hold.
  @MainActor
  func executeDragGesture(
    activeApp: XCUIApplication,
    x: Double,
    y: Double,
    x2: Double,
    y2: Double,
    durationMs: Double?,
    message: String,
    synthesizedContext: SynthesizedCoordinateContext? = nil,
    synthesizedProfile: SynthesizedDragProfile? = nil
  ) throws -> Response {
    let durationMs = durationMs ?? runnerDefaultDragDurationMs
    let commandName = dragCommandName(message: message)
    guard x.isFinite, y.isFinite, x2.isFinite, y2.isFinite else {
      return Response(
        ok: false,
        error: ErrorPayload(code: RunnerWireErrorCode.invalidArgs, message: "\(commandName) requires finite coordinates")
      )
    }
    if let synthesizedProfile, let synthesizedResponse = try executeSynthesizedDragGesture(
      activeApp: activeApp,
      x: x,
      y: y,
      x2: x2,
      y2: y2,
      durationMs: durationMs,
      message: message,
      context: synthesizedContext,
      profile: synthesizedProfile
    ) {
      return synthesizedResponse
    }
    return try executeCoordinateDrag(
      activeApp: activeApp,
      x: x,
      y: y,
      x2: x2,
      y2: y2,
      holdDuration: synthesizedProfile == nil
        ? coordinateDragHoldDuration()
        : profiledCoordinateDragHoldDuration(durationMs: durationMs),
      message: message
    )
  }

  /// Callers own the hold duration.
  @MainActor
  private func executeCoordinateDrag(
    activeApp: XCUIApplication,
    x: Double,
    y: Double,
    x2: Double,
    y2: Double,
    holdDuration: TimeInterval,
    message: String
  ) throws -> Response {
    let dragPoints = try keyboardAvoidingDragPoints(app: activeApp, x: x, y: y, x2: x2, y2: y2)
    let dragFrame = try resolvedDragVisualizationFrame(
      app: activeApp,
      x: dragPoints.x,
      y: dragPoints.y,
      x2: dragPoints.x2,
      y2: dragPoints.y2
    )
    let (timing, outcome) = try performGesture(activeApp) {
      try dragAt(
        app: activeApp,
        x: dragPoints.x,
        y: dragPoints.y,
        x2: dragPoints.x2,
        y2: dragPoints.y2,
        holdDuration: holdDuration
      )
    }
    if let response = unsupportedResponse(for: outcome) {
      return response
    }
    return gestureResponse(message: message, timing: timing, frame: .drag(dragFrame))
  }

  @MainActor
  private func executeSynthesizedDragGesture(
    activeApp: XCUIApplication,
    x: Double,
    y: Double,
    x2: Double,
    y2: Double,
    durationMs: Double,
    message: String,
    context: SynthesizedCoordinateContext?,
    profile: SynthesizedDragProfile
  ) throws -> Response? {
#if os(iOS)
    let context = try context ?? synthesizedCoordinateContext(app: activeApp)
    guard let plan = try axFreeSynthesizedDragPlan(
      app: activeApp,
      x: x,
      y: y,
      x2: x2,
      y2: y2,
      context: context
    )
    else {
      return Response(
        ok: false,
        error: ErrorPayload(
          code: RunnerWireErrorCode.invalidArgs,
          message: "\(dragCommandName(message: message)) could not resolve a finite synthesized coordinate frame"
        )
      )
    }
    return try dispatchSynthesizedDrag(
      activeApp: activeApp, plan: plan, durationMs: durationMs, message: message, profile: profile
    )
#else
    return nil
#endif
  }

#if os(iOS)
  @MainActor
  private func dispatchSynthesizedDrag(
    activeApp: XCUIApplication,
    plan: SynthesizedDragPlan,
    durationMs: Double,
    message: String,
    profile: SynthesizedDragProfile,
    allowSimulatorScroll: Bool = false
  ) throws -> Response {
    let durationMs = min(max(durationMs, 16), 10000)
    let dragFrame = DragVisualizationFrame(
      x: plan.points.x,
      y: plan.points.y,
      x2: plan.points.x2,
      y2: plan.points.y2,
      referenceWidth: Double(plan.context.geometry.windowOnScreen.rect.width),
      referenceHeight: Double(plan.context.geometry.windowOnScreen.rect.height)
    )
    switch try performSynthesizedGesture({
      try synthesizedDragAt(
        app: activeApp,
        x: plan.points.x,
        y: plan.points.y,
        x2: plan.points.x2,
        y2: plan.points.y2,
        durationMs: durationMs,
        profile: profile,
        context: plan.context,
        allowSimulatorScroll: allowSimulatorScroll
      )
    }) {
    case .performed(let timing):
      return gestureResponse(message: message, timing: timing, frame: .drag(dragFrame))
    case .refused(_, let refusal):
      return refusalResponse(refusal)
    }
  }

#if targetEnvironment(simulator)
  // Shorter HID contacts can coast after lift. Keep unmeasured display configurations on XCTest.
  static func usesSimulatorScroll(durationMs: Double, orientation: Int, screenCount: Int, hasLitPanel: Bool) -> Bool {
    (240...400).contains(durationMs) && orientation == RunnerInterfaceOrientation.portrait
      && screenCount == 1 && !hasLitPanel
  }

  static func simulatorScrollSamples(from start: CGPoint, to end: CGPoint, durationMs: Double) -> [[String: NSNumber]] {
    let count = RunnerControlledScrollFrameCount(durationMs)
    return (0...count).map { index in
      let t = Double(index) / Double(count)
      let progress = RunnerControlledScrollProgress(t)
      return [
        "x": NSNumber(value: Double(start.x) + Double(end.x - start.x) * progress),
        "y": NSNumber(value: Double(start.y) + Double(end.y - start.y) * progress),
        "offsetMs": NSNumber(value: durationMs * t),
      ]
    }
  }

  @MainActor
  func simulatorScroll(
    app: XCUIApplication, context: SynthesizedCoordinateContext, start: CGPoint, end: CGPoint,
    orientation: Int, durationMs: Double
  ) throws -> RunnerInteractionOutcome {
    var failure: NSString?
    var routedScreen: AnyObject?
    guard let touch = RunnerSimulatorTouch.prepare(
      application: app, resolvedWindow: context.dispatchWindow, screen: &routedScreen, failure: &failure
    ) else {
      let reason = (failure as String?) ?? "the scroll contact could not be prepared"
      NSLog("AGENT_DEVICE_RUNNER_SIMULATOR_HID_SCROLL outcome=unavailable reason=%@", reason)
      return .notDispatched(message: reason, hint: Self.simulatorHIDRefusalHint)
    }
    guard let size = simulatorTouchDisplayPortraitSize(
      routedScreen: routedScreen, interfaceOrientation: orientation
    ) else {
      let refusal = routedScreen == nil
        ? Self.unmeasuredSoleDisplayOutcome(gesture: "scroll")
        : Self.unmeasuredRoutedDisplayOutcome(gesture: "scroll")
      return .notDispatched(
        message: refusal.refusalText?.message ?? "The scroll display could not be measured.",
        hint: refusal.refusalText?.hint
      )
    }
    let samples = Self.simulatorScrollSamples(from: start, to: end, durationMs: durationMs)
    // HID targets the display. The app can leave the foreground during viewport resolution.
    guard app.state == .runningForeground else {
      return .notDispatched(
        message: "The scroll target left the foreground before touch-down.",
        hint: "Bring the target app to the foreground before scrolling."
      )
    }
    var down: ObjCBool = false
    let error = touch.dispatchScroll(samples: samples, screenSize: size, touchDown: &down)
    if let error {
      NSLog("AGENT_DEVICE_RUNNER_SIMULATOR_HID_SCROLL touchDown=%d reason=%@", down.boolValue, error)
      return try Self.synthesizedGestureOutcome(
        failure: error, dispatched: down.boolValue, refusalHint: Self.simulatorHIDRefusalHint
      )
    }
    logSynthesizedDispatch(
      kind: "simulator-scroll", start: start, end: end,
      referenceFrame: context.geometry.windowOnScreen.rect, orientation: orientation
    )
    return .performed
  }
#endif
#endif

  /// Adds the #2500 avoidance evidence to a scroll response. Only the frame resolver knows whether
  /// it trimmed the swipe for a keyboard, and only `scroll` has this evidence to carry, so it is
  /// attached where the frame was resolved rather than threaded through every gesture response.
  /// The refusal a keyboard forces. It performs no gesture: swiping into the keys would leave the
  /// surface where it was, which the daemon's no-progress fingerprint reads as a stuck container
  /// (#2499) and an agent reads as a broken scroll. The TS owner maps the code to the
  /// `scroll_keyboard_occludes_surface` reason and the "dismiss the keyboard" hint.
  func scrollKeyboardOccludedResponse(
    direction: String,
    keyboardMinY: Double,
    visibleHeight: Double
  ) -> Response {
    return Response(
      ok: false,
      error: ErrorPayload(
        code: ScrollViewportPolicy.occlusionRunnerCode,
        message: String(
          format:
            "scroll %@ refused: the keyboard leaves %.0fpt of visible surface above it, too little to swipe",
          direction,
          visibleHeight
        )
      )
    )
  }

  private func dragCommandName(message: String) -> String {
    return message == "scrolled" ? "scroll" : "drag"
  }
}
