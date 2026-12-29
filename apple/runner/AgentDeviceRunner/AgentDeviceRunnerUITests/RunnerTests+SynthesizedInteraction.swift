import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  @MainActor
  func synthesizedDragAt(
    app: XCUIApplication,
    x: Double,
    y: Double,
    x2: Double,
    y2: Double,
    durationMs: Double,
    profile: SynthesizedDragProfile,
    context: SynthesizedCoordinateContext? = nil
  ) throws -> RunnerInteractionOutcome {
#if os(iOS)
    guard x.isFinite, y.isFinite, x2.isFinite, y2.isFinite else {
      return .unsupported(
        message: "synthesized coordinate drag requires finite coordinates",
        hint: "Retry with finite x, y, x2, and y2 values."
      )
    }
    // The window and display refusals come before the synthesis is handed anything: nothing was sent.
    guard let context = try context ?? synthesizedCoordinateContext(app: app) else {
      return .notDispatched(
        message: "synthesized coordinate drag could not resolve an app window with a finite screen frame",
        hint: "Retry after the app is foregrounded, or use a plain screenshot to choose coordinates."
      )
    }
    guard let geometry = digitizerGeometry(app: app, surface: context.geometry) else {
      let unmeasured = Self.unmeasuredSoleDisplayOutcome(gesture: "drag").refusalText
      return .notDispatched(
        message: unmeasured?.message ?? "drag could not measure the display",
        hint: unmeasured?.hint
      )
    }
    let frame = context.geometry.windowOnScreen.rect
    let start = geometry.digitizerPoint(from: SurfacePoint(CGPoint(x: x, y: y))).point
    let end = geometry.digitizerPoint(from: SurfacePoint(CGPoint(x: x2, y: y2))).point
#if targetEnvironment(simulator)
    if profile == .controlledScroll, y2 < y, Self.usesSimulatorScroll(
      durationMs: durationMs, orientation: geometry.orientation,
      screenCount: XCUIScreen.screens.count, hasLitPanel: requestLitPanel != nil
    ) {
      return try simulatorScroll(
        app: app, context: context, start: start, end: end,
        orientation: geometry.orientation, durationMs: durationMs
      )
    }
#endif
    logSynthesizedDispatch(
      kind: "drag",
      start: start,
      end: end,
      referenceFrame: frame,
      orientation: context.geometry.orientation
    )
    var dispatched: ObjCBool = false
    let failure = RunnerSynthesizedGesture.synthesizeDrag(
      withApplication: app,
      resolvedWindow: context.dispatchWindow,
      interfaceOrientation: geometry.orientation,
      drag: RunnerSynthesizedDrag(start: start, end: end, durationMs: durationMs,
                                  controlledScroll: ObjCBool(profile != .fastSwipe)),
      dispatched: &dispatched
    )
    return try Self.synthesizedGestureOutcome(
      failure: failure,
      dispatched: dispatched.boolValue,
      refusalHint: "Private XCTest event synthesis is required for AX-free coordinate drag on iOS; update Xcode if this persists."
    )
#elseif os(tvOS)
    return .unsupported(
      message: "coordinate drag is not supported on tvOS",
      hint: "tvOS has no coordinate input; use remote-driven swipe/scroll to move focus instead."
    )
#else
    return .unsupported(
      message: "coordinate drag is not supported on macOS",
      hint: "macOS automation has no touchscreen; use mouse-driven interactions instead."
    )
#endif
  }

  @MainActor
  func synthesizedTapAt(
    app: XCUIApplication,
    x: Double,
    y: Double,
    context: SynthesizedCoordinateContext? = nil,
    deadline: Date? = nil,
    continuesSeries: Bool = false
  ) throws -> RunnerInteractionOutcome? {
#if os(iOS)
    guard x.isFinite, y.isFinite else {
      return .unsupported(
        message: "synthesized coordinate tap requires finite coordinates",
        hint: "Retry with finite x and y values."
      )
    }
    let context = try context ?? synthesizedCoordinateContext(app: app)
    let resolution = pointGestureTarget(
      app: app,
      x: x,
      y: y,
      context: context,
      gesture: .tap
    )
    guard case .target(
      let point,
      let resolvedWindow,
      let referenceFrame,
      let orientation,
      let fallbackDisplayPortraitSize
    ) = resolution else {
      return resolution.refusal
    }
    logSynthesizedDispatch(
      kind: "tap",
      start: point,
      end: nil,
      referenceFrame: referenceFrame,
      orientation: orientation
    )
#if targetEnvironment(simulator)
    return try simulatorHIDTap(
      app: app,
      point: point,
      resolvedWindow: resolvedWindow,
      interfaceOrientation: orientation,
      fallbackPortraitSize: fallbackDisplayPortraitSize,
      deadline: deadline,
      continuesSeries: continuesSeries
    )
#else
    var message: NSString?
    let status = RunnerSynthesizedGesture.synthesizeTap(
      withApplication: app,
      resolvedWindow: resolvedWindow,
      interfaceOrientation: orientation,
      point: point,
      deadline: deadline,
      errorMessage: &message
    )
    if status == .deadlineExceeded { return nil }
    return try Self.synthesizedGestureOutcome(
      failure: status == .succeeded ? nil : (message as String? ?? "private XCTest event synthesis failed"),
      dispatched: status == .failedAfterHandOff,
      refusalHint: "This tap uses private XCTest event-synthesis APIs; rebuild the runner with a supported Xcode if this persists."
    )
#endif
#elseif os(tvOS)
    return .unsupported(
      message: "coordinate tap is not supported on tvOS; move focus with swipe or scroll, then select the focused element",
      hint: "tvOS has no coordinate input; move focus with swipe/scroll to the target, then select it."
    )
#else
    return .unsupported(
      message: "synthesized coordinate tap is not supported on macOS",
      hint: "macOS automation has no touchscreen; use mouse-driven interactions instead."
    )
#endif
  }

#if os(iOS)
  /// A long press is one stationary contact held for `durationMs`, synthesized like a tap: it needs
  /// no app tree, so on a tree XCTest cannot serialize it lands through the sole-screen route.
  @MainActor
  func synthesizedLongPressAt(
    app: XCUIApplication,
    x: Double,
    y: Double,
    durationMs: Double,
    context: SynthesizedCoordinateContext?
  ) throws -> RunnerInteractionOutcome {
    guard x.isFinite, y.isFinite, durationMs.isFinite, durationMs > 0 else {
      return .unsupported(
        message: "synthesized coordinate long press requires finite coordinates and a positive duration",
        hint: "Retry with finite x and y values and a positive durationMs."
      )
    }
    let resolution = pointGestureTarget(
      app: app,
      x: x,
      y: y,
      context: context,
      gesture: .longpress
    )
    guard case .target(let point, let resolvedWindow, let referenceFrame, let orientation, _) = resolution else {
      return resolution.refusal
    }
    logSynthesizedDispatch(
      kind: "longPress",
      start: point,
      end: nil,
      referenceFrame: referenceFrame,
      orientation: orientation
    )
    let samples: [[String: NSNumber]] = [0, durationMs].map { offsetMs in
      [
        "x": NSNumber(value: Double(point.x)),
        "y": NSNumber(value: Double(point.y)),
        "offsetMs": NSNumber(value: offsetMs),
      ]
    }
    var dispatched: ObjCBool = false
    let failure = RunnerSynthesizedGesture.synthesizeGesture(
      withApplication: app,
      resolvedWindow: resolvedWindow,
      interfaceOrientation: orientation,
      pointerSamples: [samples],
      dispatched: &dispatched
    )
    return try Self.synthesizedGestureOutcome(
      failure: failure,
      dispatched: dispatched.boolValue,
      refusalHint: "Private XCTest event synthesis is required for an AX-free long press on iOS; update Xcode if this persists."
    )
  }
#endif

  func keyboardAvoidingDragPoints(
    app: XCUIApplication,
    x: Double,
    y: Double,
    x2: Double,
    y2: Double
  ) throws -> DragPoints {
    let original = DragPoints(x: x, y: y, x2: x2, y2: y2)
#if os(iOS)
    guard let keyboardFrame = visibleKeyboardFrame(app: app) else {
      return original
    }
    let minX = min(x, x2)
    let minY = min(y, y2)
    let gestureBounds = CGRect(
      x: CGFloat(minX),
      y: CGFloat(minY),
      width: CGFloat(max(abs(x2 - x), 1)),
      height: CGFloat(max(abs(y2 - y), 1))
    )
    guard gestureBounds.intersects(keyboardFrame) else {
      return original
    }

    let appFrame = try onScreenWindowFrame(app: app)
    guard !appFrame.isEmpty else {
      return original
    }

    let padding: Double = 12
    let targetMaxY = Double(keyboardFrame.minY) - padding
    let currentMaxY = max(y, y2)
    let shift = currentMaxY - targetMaxY
    guard shift > 0 else {
      return original
    }

    let adjustedY = y - shift
    let adjustedY2 = y2 - shift
    guard min(adjustedY, adjustedY2) >= Double(appFrame.minY) + padding else {
      return original
    }

    NSLog(
      "AGENT_DEVICE_RUNNER_KEYBOARD_AVOIDING_DRAG from=(%.1f,%.1f)->(%.1f,%.1f) adjusted=(%.1f,%.1f)->(%.1f,%.1f) keyboardMinY=%.1f",
      x,
      y,
      x2,
      y2,
      x,
      adjustedY,
      x2,
      adjustedY2,
      Double(keyboardFrame.minY)
    )
    return DragPoints(x: x, y: adjustedY, x2: x2, y2: adjustedY2)
#else
    return original
#endif
  }

  func resolvedTouchVisualizationFrame(app: XCUIApplication, x: Double, y: Double) throws -> TouchVisualizationFrame {
    let resolved = try resolveCoordinateWindow(app: app)
    // Without a window the fallback frame is the app's own, so a windowless tree reads it once.
    let appFrame = resolved.window == nil ? resolved.frame : try readableAppFrame(app: app)
    let referenceFrame = touchReferenceFrame(app: app, resolved: resolved)
    let originX = appFrame.isEmpty ? referenceFrame.minX : appFrame.minX
    let originY = appFrame.isEmpty ? referenceFrame.minY : appFrame.minY
    return TouchVisualizationFrame(
      x: originX + x,
      y: originY + y,
      referenceWidth: referenceFrame.width,
      referenceHeight: referenceFrame.height
    )
  }

  /// The touch visualization frame of a synthesized gesture, read from its context instead of the
  /// app tree.
  func touchVisualizationFrame(
    point: SurfacePoint<InterfaceScreenSpace>,
    context: SynthesizedCoordinateContext
  ) -> TouchVisualizationFrame {
    TouchVisualizationFrame(
      x: Double(point.point.x),
      y: Double(point.point.y),
      referenceWidth: Double(context.geometry.windowOnScreen.rect.width),
      referenceHeight: Double(context.geometry.windowOnScreen.rect.height)
    )
  }

  func resolvedDragVisualizationFrame(
    app: XCUIApplication,
    x: Double,
    y: Double,
    x2: Double,
    y2: Double
  ) throws -> DragVisualizationFrame {
    let start = try resolvedTouchVisualizationFrame(app: app, x: x, y: y)
    let end = try resolvedTouchVisualizationFrame(app: app, x: x2, y: y2)
    return DragVisualizationFrame(
      x: start.x,
      y: start.y,
      x2: end.x,
      y2: end.y,
      referenceWidth: start.referenceWidth,
      referenceHeight: start.referenceHeight
    )
  }

  /// The resolved window's frame, or the app's own frame where no window answers, clear of the
  /// keyboard.
  func resolvedTouchReferenceFrame(app: XCUIApplication) throws -> CGRect {
    touchReferenceFrame(app: app, resolved: try resolveCoordinateWindow(app: app))
  }

  private func touchReferenceFrame(app: XCUIApplication, resolved: (window: XCUIElement?, frame: CGRect)) -> CGRect {
    if resolved.window != nil || !resolved.frame.isEmpty {
      return frameAvoidingKeyboard(app: app, frame: resolved.frame)
    }
    return CGRect(x: 0, y: 0, width: 0, height: 0)
  }

  /// The viewport the portable gesture planner lays pointer paths in: the frame of the synthesized
  /// context its record is routed through, so a tree with no window whose app provably fills its
  /// sole screen plans on that screen, the same route a synthesized tap or scroll takes.
  @MainActor
  func gestureViewportFrame(app: XCUIApplication, includesKeyboard: Bool = false, displayViewport: Bool = false) throws -> CGRect {
#if os(iOS)
    if displayViewport {
      return try requireRequestLitPanelSurface(app: app).geometry.digitizerBasis.rect
    }
    if let context = try synthesizedCoordinateContext(app: app) {
      let frame = context.geometry.windowOnScreen.rect
      return includesKeyboard || context.resolvedWindow == nil ? frame : frameAvoidingKeyboard(app: app, frame: frame)
    }
    let frame = try readableAppFrame(app: app)
    return includesKeyboard ? frame : frameAvoidingKeyboard(app: app, frame: frame)
#else
    return try resolvedTouchReferenceFrame(app: app)
#endif
  }

  private func frameAvoidingKeyboard(app: XCUIApplication, frame: CGRect) -> CGRect {
#if os(iOS)
    guard let keyboardFrame = visibleKeyboardFrame(app: app), !frame.isEmpty else {
      return frame
    }
    let intersection = frame.intersection(keyboardFrame)
    guard !intersection.isNull && intersection.height > 0 else {
      return frame
    }
    let keyboardCoverage = intersection.width / max(frame.width, 1)
    guard keyboardCoverage >= 0.5 else {
      return frame
    }
    let safeHeight = keyboardFrame.minY - frame.minY
    guard safeHeight >= frame.height * 0.25 else {
      return frame
    }
    return CGRect(x: frame.minX, y: frame.minY, width: frame.width, height: safeHeight)
#else
    return frame
#endif
  }

  @MainActor
  func axFreeSynthesizedDragPlan(
    app: XCUIApplication,
    x: Double,
    y: Double,
    x2: Double,
    y2: Double,
    context: SynthesizedCoordinateContext? = nil
  ) throws -> SynthesizedDragPlan? {
#if os(iOS)
    let context = try context ?? synthesizedCoordinateContext(app: app)
    guard x.isFinite, y.isFinite, x2.isFinite, y2.isFinite,
      let context
    else {
      return nil
    }
    let points = context.allowsKeyboardProbe
      ? try keyboardAvoidingDragPoints(app: app, x: x, y: y, x2: x2, y2: y2)
      : DragPoints(x: x, y: y, x2: x2, y2: y2)
    return SynthesizedDragPlan(
      points: points,
      context: context
    )
#else
    return nil
#endif
  }

  func logSynthesizedDispatch(
    kind: String,
    start: CGPoint,
    end: CGPoint?,
    referenceFrame: CGRect,
    orientation: Int
  ) {
    if let end {
      NSLog(
        "AGENT_DEVICE_RUNNER_SYNTHESIZED_DISPATCH kind=%@ start=(%.1f,%.1f) end=(%.1f,%.1f) reference=(%.1f,%.1f,%.1f,%.1f) orientation=%d",
        kind,
        Double(start.x),
        Double(start.y),
        Double(end.x),
        Double(end.y),
        Double(referenceFrame.origin.x),
        Double(referenceFrame.origin.y),
        Double(referenceFrame.width),
        Double(referenceFrame.height),
        orientation
      )
      return
    }
    NSLog(
      "AGENT_DEVICE_RUNNER_SYNTHESIZED_DISPATCH kind=%@ point=(%.1f,%.1f) reference=(%.1f,%.1f,%.1f,%.1f) orientation=%d",
      kind,
      Double(start.x),
      Double(start.y),
      Double(referenceFrame.origin.x),
      Double(referenceFrame.origin.y),
      Double(referenceFrame.width),
      Double(referenceFrame.height),
      orientation
    )
  }

  @MainActor
  func synthesizedCoordinateContext(app: XCUIApplication) throws -> SynthesizedCoordinateContext? {
#if os(iOS)
    var health = mainOwned.accessibilityHealth
    let windowSource: SynthesizedWindowSource
    let geometry: SurfaceGeometry
    if requestLitPanel != nil {
      let booked = try requireRequestLitPanelSurface(app: app)
      guard let context = SynthesizedCoordinateContext(
        validating: booked.geometry,
        windowSource: .resolved(booked.window, fillsSoleScreen: false),
        accessibilityHealth: health
      ) else { throw RunnerAppScreenCaptureFailure.unresolvedScreen }
      return context
    }
    if let resolved = resolveRunnerWindowElement(app: app) {
      geometry = surfaceGeometry(windowFrame: resolved.frame, app: app)
      let soleScreen = soleScreenGeometry(app: app, phoneOnly: true, orientation: geometry.orientation)
      windowSource = .resolved(
        resolved.window,
        fillsSoleScreen: soleScreen?.windowOnScreen.rect == resolved.frame
      )
    } else {
      let soleScreen = soleScreenGeometry(app: app)
      NSLog(
        "AGENT_DEVICE_RUNNER_SYNTHESIZED_SOLE_SCREEN_ROUTE resolved=%@",
        soleScreen.map { NSCoder.string(for: $0.windowOnScreen.rect) } ?? "none"
      )
      guard let soleScreen else { return nil }
      geometry = soleScreen
      // The windows query just failed on this tree, so this gesture's keyboard probes would fail on
      // it too, after XCTest's own retries.
      health = .unavailable
      windowSource = .soleScreen
    }
    return SynthesizedCoordinateContext(
      validating: geometry,
      windowSource: windowSource,
      accessibilityHealth: health
    )
#else
    return nil
#endif
  }

  /// A coordinate tap's or long press's context that needs no windows query, or nil when the gesture
  /// must resolve its window. On an iPhone with one screen the app fills that screen, so the screen
  /// in the app's orientation is the window frame and the record routes to the screen, so the windows query (three
  /// XCTest round trips on every gesture) would only repeat it.
  @MainActor
  func deferredWindowTapContext(app: XCUIApplication) -> SynthesizedCoordinateContext? {
#if os(iOS)
    guard requestLitPanel == nil, let geometry = soleScreenGeometry(app: app, phoneOnly: true) else { return nil }
    return SynthesizedCoordinateContext(
      validating: geometry,
      windowSource: .deferred,
      accessibilityHealth: mainOwned.accessibilityHealth
    )
#else
    return nil
#endif
  }

#if os(iOS)
  /// Sole-screen geometry with a single app orientation sample: when
  /// the app provably fills the device's only screen, its window is that screen. A deep app tree
  /// makes the windows query fail with `kAXErrorIllegalArgument`, and without this route every
  /// synthesized tap and scroll on such a screen failed even though synthesis itself needs no tree.
  /// `RunnerResolveSoleScreen` owns which devices prove that — an iPhone always, an iPad only while
  /// the app fills the screen — so this reads the same answer the record's routing takes, and
  /// anything else (a windowed iPad, a multi-screen foldable) keeps requiring a window.
  /// `phoneOnly` admits by the phone idiom alone, the rule `RunnerResolveSoleScreen` applies to an
  /// iPhone, and names no frame elsewhere: the screen size read already requires exactly one screen,
  /// so a caller asking on every gesture skips the admission's screens query, which dispatch repeats
  /// anyway, and never pays an iPad's fills-screen probe.
  @MainActor
  func soleScreenGeometry(
    app: XCUIApplication,
    phoneOnly: Bool = false,
    orientation: Int? = nil
  ) -> SurfaceGeometry? {
    let admitted = phoneOnly ? UIDevice.current.userInterfaceIdiom == .phone : soleScreenRouteAdmits(app)
    guard admitted else { return nil }
    let orientation = orientation ?? Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app))
    guard let size = soleDisplayPortraitSize(),
          let frame = Self.soleScreenReferenceFrame(portraitSize: size, interfaceOrientation: orientation)
    else { return nil }
    return SurfaceGeometry(windowOnScreen: SurfaceRect(frame), panelNativeSize: nil, orientation: orientation)
  }

  /// The sole-screen admission rule `RunnerResolveSoleScreen` owns: an iPhone by its idiom, an iPad
  /// only on the fills-screen proof.
  @MainActor
  private func soleScreenRouteAdmits(_ app: XCUIApplication) -> Bool {
    var resolvedScreen: AnyObject?
    var resolvedDisplayID: UInt = 0
    return RunnerResolveSoleScreen(app, &resolvedScreen, &resolvedDisplayID) == nil
  }

  @MainActor
  func digitizerGeometry(app: XCUIApplication, surface: SurfaceGeometry) -> SurfaceGeometry? {
    if surface.panelNativeSize != nil { return surface }
    guard XCUIScreen.screens.count == 1 else { return surface }
    switch surface.orientation {
    case RunnerInterfaceOrientation.landscapeLeft, RunnerInterfaceOrientation.landscapeRight,
      RunnerInterfaceOrientation.portraitUpsideDown:
      break
    default:
      return surface
    }
    let window = surface.windowOnScreen.rect
    let portraitSize = soleDisplayPortraitSize()
    if let portraitSize, Self.panelContainsWindow(
      portraitSize: portraitSize,
      window: window,
      orientation: surface.orientation
    ) || Self.panelCoversWindowSize(
      portraitSize: portraitSize,
      window: window,
      orientation: surface.orientation
    ) {
      return SurfaceGeometry(windowOnScreen: surface.windowOnScreen,
                             panelNativeSize: portraitSize, orientation: surface.orientation)
    }
    let routeAdmits = soleScreenRouteAdmits(app)
    let basis = routeAdmits ? "window" : "refused"
    if let portraitSize {
      if let raw = mainOwned.soleDisplayMeasurement {
        NSLog(
          "AGENT_DEVICE_RUNNER_APP_SCREEN_UNRESOLVED stage=rotation-basis basis=%@ bounds=(%g,%g %gx%g) scale=%g points=(%gx%g) window=(%g,%g %gx%g)",
          basis,
          raw.bounds.origin.x, raw.bounds.origin.y, raw.bounds.size.width, raw.bounds.size.height,
          raw.scale,
          raw.points.width, raw.points.height,
          window.origin.x, window.origin.y, window.size.width, window.size.height
        )
      } else {
        NSLog(
          "AGENT_DEVICE_RUNNER_APP_SCREEN_UNRESOLVED stage=rotation-basis basis=%@ bounds=unknown scale=unknown points=(%gx%g) window=(%g,%g %gx%g)",
          basis,
          portraitSize.width, portraitSize.height,
          window.origin.x, window.origin.y, window.size.width, window.size.height
        )
      }
    } else {
      NSLog("AGENT_DEVICE_RUNNER_APP_SCREEN_UNRESOLVED stage=rotation-basis basis=%@", basis)
    }
    return routeAdmits ? surface : nil
  }

  /// Portrait size matching a window-based rotation fallback after rejecting an undersized display
  /// report, so simulator HID normalization divides by the same display box `digitizerGeometry`
  /// rotated against (#5804). An unreadable sole display keeps its HID refusal (#4091).
  @MainActor
  func fallbackDisplayPortraitSize(for geometry: SurfaceGeometry) -> CGSize? {
    guard geometry.panelNativeSize == nil,
      XCUIScreen.screens.count == 1,
      mainOwned.soleDisplayPortraitSize != nil
    else { return nil }
    let size = geometry.windowOnScreen.rect.size
    guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else { return nil }
    switch geometry.orientation {
    case RunnerInterfaceOrientation.landscapeLeft, RunnerInterfaceOrientation.landscapeRight:
      return CGSize(width: size.height, height: size.width)
    case RunnerInterfaceOrientation.portraitUpsideDown:
      return CGSize(width: size.width, height: size.height)
    default:
      return nil
    }
  }

  /// The oriented panel frame, or nil when the panel or the window has no usable numbers.
  private static func comparablePanelFrame(portraitSize: CGSize, window: CGRect, orientation: Int) -> CGRect? {
    guard window.minX.isFinite, window.minY.isFinite, window.maxX.isFinite, window.maxY.isFinite
    else { return nil }
    return SurfaceGeometry.panelFrame(nativeSize: portraitSize, orientation: orientation)
  }

  /// Physical iPhones can report a test-host display smaller than the app window (#5804).
  static func panelContainsWindow(
    portraitSize: CGSize,
    window: CGRect,
    orientation: Int
  ) -> Bool {
    guard let panel = comparablePanelFrame(portraitSize: portraitSize, window: window, orientation: orientation)
    else { return false }
    let tolerance = SnapshotGeometrySpace.quarterTurnTolerance
    return panel.minX - tolerance <= window.minX
      && panel.minY - tolerance <= window.minY
      && panel.maxX + tolerance >= window.maxX
      && panel.maxY + tolerance >= window.maxY
  }

  /// A partially off-screen placed window can extend past the panel edges while still fitting
  /// within the display's dimensions; only a window larger than the panel proves an undersized
  /// display report (#5804).
  static func panelCoversWindowSize(
    portraitSize: CGSize,
    window: CGRect,
    orientation: Int
  ) -> Bool {
    guard let panel = comparablePanelFrame(portraitSize: portraitSize, window: window, orientation: orientation),
      window.size.width >= 0, window.size.height >= 0
    else { return false }
    let tolerance = SnapshotGeometrySpace.quarterTurnTolerance
    return panel.width + tolerance >= window.width && panel.height + tolerance >= window.height
  }

  func surfaceGeometry(windowFrame: CGRect, app: XCUIApplication) -> SurfaceGeometry {
    SurfaceGeometry(windowOnScreen: SurfaceRect(windowFrame),
                    panelNativeSize: requestLitPanel.map { CGSize(width: $0.widthPt, height: $0.heightPt) },
                    orientation: Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app)))
  }

  private enum SynthesizedPointGesture: String {
    case tap
    case longpress

    /// The gesture's name in the unresolved-window refusal, which predates this enum.
    var unresolvedWindowName: String { self == .tap ? "tap" : "long press" }
  }

  private enum PointGestureResolution {
    /// A nil `resolvedWindow` routes the record to the sole screen.
    case target(
      point: CGPoint,
      resolvedWindow: XCUIElement?,
      referenceFrame: CGRect,
      orientation: Int,
      fallbackDisplayPortraitSize: CGSize?
    )
    case refused(RunnerInteractionOutcome)

    /// Read only on the branch that is not a target, so its `.performed` answer is never returned.
    var refusal: RunnerInteractionOutcome {
      if case .refused(let outcome) = self { return outcome }
      return .performed
    }
  }

#if targetEnvironment(simulator)
  /// Taps `point` (native portrait points) with one touchscreen HID contact from inside the
  /// simulator, its only tap route. XCTest event synthesis spends about 280 ms per tap waiting on its
  /// own round trip; this contact returns once the finger lifts. A contact that cannot be prepared,
  /// or that never went down, sent nothing: it throws a gesture-not-sent refusal, because
  /// that is a broken simulator runtime, which no XCTest gesture may hide. A contact that went down
  /// and then failed may have reached the app, so it throws `RunnerGestureOutcomeUnknown` and nothing
  /// repeats it. Nil: the deadline passed before the contact.
  @MainActor
  private func simulatorHIDTap(
    app: XCUIApplication,
    point: CGPoint,
    resolvedWindow: XCUIElement?,
    interfaceOrientation: Int,
    fallbackPortraitSize: CGSize?,
    deadline: Date?,
    continuesSeries: Bool
  ) throws -> RunnerInteractionOutcome? {
    let startedAt = Date()
    // The windowless route's only box is the cached sole screen: measure it before prepare opens an
    // IOKit client, so a broken host's repeated presses neither open a client nor log a touchscreen
    // selection for a contact that is never sent. A resolved window can still carry its own routed
    // box, which only prepare knows, so its refusal waits for the measurement below.
    if resolvedWindow == nil,
      simulatorTouchDisplayPortraitSize(
        interfaceOrientation: interfaceOrientation,
        fallbackPortraitSize: fallbackPortraitSize
      ) == nil {
      let reason = "the display size could not be read"
      NSLog("AGENT_DEVICE_RUNNER_SIMULATOR_HID_TAP outcome=unavailable reason=%@", reason)
      throw Self.simulatorHIDTapRefusal(reason: reason)
    }
    var failure: NSString?
    var routedScreen: AnyObject?
    guard let touch = RunnerSimulatorTouch.prepare(
      application: app,
      resolvedWindow: resolvedWindow,
      screen: &routedScreen,
      failure: &failure
    ) else {
      let reason = (failure as String?) ?? "the display size could not be read"
      NSLog("AGENT_DEVICE_RUNNER_SIMULATOR_HID_TAP outcome=unavailable reason=%@", reason)
      throw Self.simulatorHIDTapRefusal(reason: reason)
    }
    guard let screenSize = simulatorTouchDisplayPortraitSize(
      routedScreen: routedScreen,
      interfaceOrientation: interfaceOrientation,
      fallbackPortraitSize: fallbackPortraitSize
    )
    else {
      let reason = "the display size could not be read"
      NSLog("AGENT_DEVICE_RUNNER_SIMULATOR_HID_TAP outcome=unavailable reason=%@", reason)
      throw Self.simulatorHIDTapRefusal(reason: reason)
    }
    if let deadline, deadline.timeIntervalSinceNow <= 0 { return nil }
    let preparedAt = Date()
    var touchDown: ObjCBool = false
    var missedDeadline: ObjCBool = false
    let message = touch.dispatchTap(
      at: point,
      screenSize: screenSize,
      continuesSeries: continuesSeries,
      deadline: deadline,
      missedDeadline: &missedDeadline,
      touchDown: &touchDown
    )
    NSLog(
      "AGENT_DEVICE_RUNNER_SIMULATOR_HID_TAP outcome=%@ prepareMs=%.1f dispatchMs=%.1f",
      message == nil ? "performed" : (missedDeadline.boolValue ? "deadline" : (touchDown.boolValue ? "interrupted" : "not-sent")),
      preparedAt.timeIntervalSince(startedAt) * 1000,
      Date().timeIntervalSince(preparedAt) * 1000
    )
    // Past its deadline the contact sent nothing, which is the no-activation outcome.
    if missedDeadline.boolValue { return nil }
    guard let message else { return .performed }
    guard touchDown.boolValue else { throw Self.simulatorHIDTapRefusal(reason: message) }
    throw RunnerGestureOutcomeUnknown(
      message: message,
      hint: "Check the screen with snapshot before you retry; the tap may already have run."
    )
  }

  /// The hint of every simulator HID refusal. A contact that cannot be prepared or never went down
  /// means a broken simulator runtime or host, so foregrounding the app does not help.
  static let simulatorHIDRefusalHint =
    "Restart the simulator. If the failure persists, rebuild the runner."

  static func simulatorHIDTapRefusal(reason: String) -> RunnerUnsupportedOperationRefusal {
    RunnerUnsupportedOperationRefusal(
      kind: .gestureNotSent,
      message: "simulator tap could not send a touchscreen HID contact: \(reason)",
      hint: simulatorHIDRefusalHint
    )
  }
#endif

  /// Where a synthesized point gesture lands: its native point and the window that routes it, or the
  /// refusal that stops it before dispatch.
  @MainActor
  private func pointGestureTarget(
    app: XCUIApplication,
    x: Double,
    y: Double,
    context: SynthesizedCoordinateContext?,
    gesture: SynthesizedPointGesture
  ) -> PointGestureResolution {
    if let context {
      guard let geometry = digitizerGeometry(app: app, surface: context.geometry) else {
        return .refused(Self.unmeasuredSoleDisplayOutcome(gesture: gesture.rawValue))
      }
      let point = geometry.digitizerPoint(from: SurfacePoint(CGPoint(x: x, y: y))).point
      return .target(
        point: point,
        resolvedWindow: context.dispatchWindow,
        referenceFrame: context.geometry.windowOnScreen.rect,
        orientation: geometry.orientation,
        fallbackDisplayPortraitSize: fallbackDisplayPortraitSize(for: geometry)
      )
    }
    let orientation = Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app))
    if let unrotated = unrotatedSoleScreenPoint(app: app, x: x, y: y, interfaceOrientation: orientation) {
      return .target(
        point: unrotated,
        resolvedWindow: nil,
        referenceFrame: .null,
        orientation: orientation,
        fallbackDisplayPortraitSize: nil
      )
    }
    return .refused(
      .unsupported(
        message: "synthesized coordinate \(gesture.unresolvedWindowName) could not resolve an app window with a finite screen frame",
        hint: "Retry after the app is foregrounded, or use a plain screenshot to choose coordinates."
      )
    )
  }

  /// A point gesture with no context: no window resolved and the sole screen's size is unreadable,
  /// so there is no box (#4091). On an admitted sole screen a portrait turn leaves the point as it
  /// is, so it is dispatched as given; any other turn needs the box and refuses. Nil refuses.
  @MainActor
  private func unrotatedSoleScreenPoint(
    app: XCUIApplication,
    x: Double,
    y: Double,
    interfaceOrientation: Int
  ) -> CGPoint? {
    guard XCUIScreen.screens.count == 1, soleScreenRouteAdmits(app) else { return nil }
    let unrotated = interfaceOrientation == RunnerInterfaceOrientation.portrait
    NSLog(
      "AGENT_DEVICE_RUNNER_APP_SCREEN_UNRESOLVED stage=rotation-basis basis=%@ window=none",
      unrotated ? "unrotated" : "refused"
    )
    return unrotated ? CGPoint(x: x, y: y) : nil
  }

  /// Not `UIScreen.main`: the runner process can read that in compatibility mode (#4091). A failed
  /// read is not kept, so the next gesture reads again.
  @MainActor
  func soleDisplayPortraitSize() -> CGSize? {
    if let cached = mainOwned.soleDisplayPortraitSize { return cached }
    let measurement = RunnerSoleScreenMeasurement()
    let screen = measurement.points
    guard screen.width > 0, screen.height > 0 else { return nil }
    let size = CGSize(width: min(screen.width, screen.height), height: max(screen.width, screen.height))
    mainOwned.soleDisplayPortraitSize = size
    mainOwned.soleDisplayMeasurement = measurement
    return size
  }

  static func unmeasuredSoleDisplayOutcome(gesture: String) -> RunnerInteractionOutcome {
    .unsupported(
      message:
        "synthesized \(gesture) could not read the size of the device's only screen, and the app is not "
        + "proven to fill it, so its coordinates cannot be rotated",
      hint: "Retry after the app is foregrounded; the runner log records why the screen size could not be read."
    )
  }

  /// The refusal for a gesture whose display was already routed by a resolved window: the screen the
  /// contact would dispatch on refused to measure itself, so the sole screen is not the missing box.
  static func unmeasuredRoutedDisplayOutcome(gesture: String) -> RunnerInteractionOutcome {
    .unsupported(
      message:
        "synthesized \(gesture) could not read the size of the screen hosting the app's window, so its "
        + "coordinates cannot be rotated",
      hint: "Retry after the app is foregrounded; the runner log records why the screen size could not be read."
    )
  }
#endif

  /// The screen, in points, in the app's interface orientation, anchored at the origin like a window
  /// frame. An unknown orientation cannot say which way to lay the screen, so it names no frame.
  static func soleScreenReferenceFrame(
    portraitSize size: CGSize,
    interfaceOrientation: Int
  ) -> CGRect? {
    SurfaceGeometry.panelFrame(nativeSize: size, orientation: interfaceOrientation)
  }

#if !os(iOS)
  func surfaceGeometry(windowFrame: CGRect, app: XCUIApplication) -> SurfaceGeometry {
    SurfaceGeometry(windowOnScreen: SurfaceRect(windowFrame), panelNativeSize: nil, orientation: 0)
  }
#endif

  func swipe(app: XCUIApplication, direction: String) throws -> DragVisualizationFrame? {
    if performTvRemoteSwipeIfAvailable(direction: direction) {
      let frame = try resolvedTouchReferenceFrame(app: app)
      let midX = frame.midX
      let midY = frame.midY
      return DragVisualizationFrame(
        x: midX,
        y: midY,
        x2: midX,
        y2: midY,
        referenceWidth: frame.width,
        referenceHeight: frame.height
      )
    }
    return nil
  }

  private func performTvRemoteSwipeIfAvailable(direction: String) -> Bool {
    switch direction {
    case "up":
      return pressTvRemote(.up)
    case "down":
      return pressTvRemote(.down)
    case "left":
      return pressTvRemote(.left)
    case "right":
      return pressTvRemote(.right)
    default:
      return false
    }
  }

  func plannedGestureValidationError(_ plan: RunnerGesturePlan) -> String? {
    guard plan.topology == "single" || plan.topology == "multi" else {
      return "planned gesture topology must be single or multi"
    }
    let isTap = plan.topology == "multi" && plan.intent == "tap"
    let supportedIntent = plan.topology == "single"
      ? plan.intent == "fling" || plan.intent == "pan"
      : isTap || plan.intent == "pan" || plan.intent == "pinch" || plan.intent == "rotate"
        || plan.intent == "transform"
    guard supportedIntent else { return "planned gesture has unsupported intent for its topology" }
    if plan.topology == "single" {
      guard plan.executionProfile == "endpoint-hold" || plan.executionProfile == "timed-pan" else {
        return "single-pointer gesture requires a supported execution profile"
      }
    } else if plan.executionProfile != nil {
      return "multi-touch gesture cannot define a single-pointer execution profile"
    }
    if let contactOrigin = plan.contactOrigin {
      guard contactOrigin == runnerScreenEdgeContactOrigin else {
        return "planned gesture has an unsupported contact origin"
      }
      guard plan.topology == "single" else {
        return "only a single-pointer gesture can start as a screen-edge touch"
      }
    }
    guard plan.durationMs.isFinite, plan.durationMs >= 16, plan.durationMs <= 10_000 else {
      return "planned gesture durationMs must be between 16 and 10000"
    }
    let viewport = plan.viewport
    guard viewport.x.isFinite, viewport.y.isFinite, viewport.width.isFinite,
      viewport.height.isFinite, viewport.width > 0, viewport.height > 0
    else {
      return "planned gesture viewport must be finite and positive"
    }
    let pointerCountMatches = plan.topology == "single"
      ? plan.pointers.count == 1
      : isTap
        ? (2...runnerGestureMaxContacts).contains(plan.pointers.count)
        : plan.pointers.count == 2
    guard pointerCountMatches else {
      return "planned gesture pointer count does not match topology"
    }
    for (index, pointer) in plan.pointers.enumerated() where pointer.pointerId != index {
      return "planned gesture requires ordered pointer ids"
    }
    let firstSamples = plan.pointers[0].samples
    guard firstSamples.count >= 2 else { return "planned pointer paths require at least two samples" }
    for pointer in plan.pointers {
      guard pointer.samples.count == firstSamples.count else {
        return "planned pointer paths require matching samples"
      }
      var previousOffset = -1.0
      for (index, sample) in pointer.samples.enumerated() {
        guard sample.offsetMs.isFinite,
          sample.offsetMs == firstSamples[index].offsetMs,
          sample.offsetMs > previousOffset
        else {
          return "planned pointer sample offsets must match and strictly increase"
        }
        let point = sample.point
        guard point.x.isFinite, point.y.isFinite,
          point.x >= viewport.x,
          point.x <= viewport.x + viewport.width,
          point.y >= viewport.y,
          point.y <= viewport.y + viewport.height
        else {
          return "planned pointer sample lies outside the viewport"
        }
        previousOffset = sample.offsetMs
      }
      guard pointer.samples.first?.offsetMs == 0,
        pointer.samples.last?.offsetMs == plan.durationMs
      else {
        return "planned pointer paths must start at 0 and end at durationMs"
      }
    }
    if isTap {
      return plannedTapValidationError(plan)
    }
    if plan.topology == "multi" {
      guard let firstStart = firstSamples.first?.point,
        let secondStart = plan.pointers[1].samples.first?.point,
        hypot(firstStart.x - secondStart.x, firstStart.y - secondStart.y) > 0
      else {
        return "planned pointer paths require a positive initial span"
      }
    }
    return nil
  }

  /// Tap contacts stay where they land, and two contacts on one point would merge into one touch.
  private func plannedTapValidationError(_ plan: RunnerGesturePlan) -> String? {
    var starts: [(x: Double, y: Double)] = []
    for pointer in plan.pointers {
      guard let start = pointer.samples.first?.point else {
        return "planned pointer paths require at least two samples"
      }
      for sample in pointer.samples where sample.point.x != start.x || sample.point.y != start.y {
        return "planned tap contacts must not move"
      }
      if starts.contains(where: { $0.x == start.x && $0.y == start.y }) {
        return "planned tap contacts must start on distinct points"
      }
      starts.append((x: start.x, y: start.y))
    }
    return nil
  }

  func plannedGestureExecution(for plan: RunnerGesturePlan) -> PlannedGestureExecution {
#if os(iOS) && targetEnvironment(simulator)
    if plan.contactOrigin == runnerScreenEdgeContactOrigin {
      return .screenEdgeTouch
    }
#elseif os(watchOS)
    // The watchOS sampled path starts a screen-edge contact on the edge itself; a fast coordinate
    // drag would start inside the plan's in-content margin and reach a row instead.
    if plan.contactOrigin == runnerScreenEdgeContactOrigin {
      return .sampled(schedule: nil)
    }
#endif
    guard plan.topology == "single" else { return .sampled(schedule: nil) }
    return plan.executionProfile == "endpoint-hold" ? .fastSwipe : .sampled(schedule: plan.executionProfile)
  }

#if os(iOS)
  /// A planned gesture's surface and each pointer's `{ x, y, offsetMs }` samples in native
  /// (portrait-up) digitizer points.
  struct NativePlannedGesture {
    let context: SynthesizedCoordinateContext
    let orientation: Int
    let pointerSamples: [[[String: NSNumber]]]
    let fallbackDisplayPortraitSize: CGSize?
  }

  enum NativePlannedGestureResolution {
    case resolved(NativePlannedGesture)
    case refused(RunnerInteractionOutcome)
  }

  @MainActor
  func nativePlannedGesture(
    app: XCUIApplication,
    plan: RunnerGesturePlan,
    gesture: String
  ) throws -> NativePlannedGestureResolution {
    // Both refusals come before the synthesis is handed anything, so the gesture sent nothing.
    guard let context = try synthesizedCoordinateContext(app: app) else {
      return .refused(.notDispatched(message: "\(gesture) could not resolve a surface", hint: nil))
    }
    guard let geometry = digitizerGeometry(app: app, surface: context.geometry) else {
      let unmeasured = Self.unmeasuredSoleDisplayOutcome(gesture: gesture).refusalText
      return .refused(.notDispatched(
        message: unmeasured?.message ?? "\(gesture) could not measure the display",
        hint: unmeasured?.hint
      ))
    }
    let pointerSamples: [[[String: NSNumber]]] = plan.pointers.map { pointer in
      pointer.samples.map { sample in
        let point = geometry.digitizerPoint(from: SurfacePoint(CGPoint(x: sample.point.x, y: sample.point.y))).point
        return [
          "x": NSNumber(value: Double(point.x)),
          "y": NSNumber(value: Double(point.y)),
          "offsetMs": NSNumber(value: sample.offsetMs),
        ]
      }
    }
    return .resolved(NativePlannedGesture(
      context: context,
      orientation: geometry.orientation,
      pointerSamples: pointerSamples,
      fallbackDisplayPortraitSize: fallbackDisplayPortraitSize(for: geometry)
    ))
  }
#endif

#if os(iOS) || os(watchOS)
  /// Hands one planned gesture's `{ x, y, offsetMs }` pointer samples to the private synthesizer and
  /// maps its result. The iOS and watchOS sampled paths differ only in how they build the samples.
  @MainActor
  func dispatchSynthesizedPointerSamples(
    app: XCUIApplication,
    window: XCUIElement?,
    orientation: Int,
    pointerSamples: [[[String: NSNumber]]]
  ) throws -> RunnerInteractionOutcome {
    var dispatched: ObjCBool = false
    let failure = RunnerSynthesizedGesture.synthesizeGesture(
      withApplication: app,
      resolvedWindow: window,
      interfaceOrientation: orientation,
      pointerSamples: pointerSamples,
      dispatched: &dispatched
    )
    return try Self.synthesizedGestureOutcome(
      failure: failure,
      dispatched: dispatched.boolValue,
      refusalHint: "This gesture uses private XCTest event-synthesis APIs; rebuild the runner with a supported Xcode if this persists."
    )
  }
#endif

  /// A synthesized gesture's result. A failure before its events reached XCTest sent nothing, so it
  /// is a `.notDispatched` refusal. A failure after may have run, so it throws
  /// `RunnerGestureOutcomeUnknown`, and nothing repeats it.
  static func synthesizedGestureOutcome(
    failure: String?,
    dispatched: Bool,
    refusalHint: String
  ) throws -> RunnerInteractionOutcome {
    guard let failure else { return .performed }
    guard dispatched else { return .notDispatched(message: failure, hint: refusalHint) }
    throw RunnerGestureOutcomeUnknown(
      message: failure,
      hint: "Check the screen with snapshot before you retry; the gesture may already have run."
    )
  }

  @MainActor
  func sampledPlannedGesture(
    app: XCUIApplication,
    plan: RunnerGesturePlan
  ) throws -> RunnerInteractionOutcome {
#if os(iOS)
    let planned: NativePlannedGesture
    switch try nativePlannedGesture(app: app, plan: plan, gesture: "gesture") {
    case .resolved(let resolved): planned = resolved
    case .refused(let outcome): return outcome
    }
    return try dispatchSynthesizedPointerSamples(
      app: app,
      window: planned.context.dispatchWindow,
      orientation: planned.orientation,
      pointerSamples: planned.pointerSamples
    )
#elseif os(tvOS)
    return .unsupported(
      message: "multi-touch gestures are not supported on tvOS",
      hint: "tvOS has no touch input; use remote-driven navigation."
    )
#elseif os(watchOS)
    return try watchSampledPlannedGesture(app: app, plan: plan)
#elseif os(visionOS)
    return .unsupported(
      message: "multi-touch gestures are not supported on visionOS",
      hint: "The current XCTest synthesizer supports iOS and iPadOS touch simulators only."
    )
#else
    return .unsupported(
      message: "multi-touch gestures are not supported on macOS",
      hint: "macOS automation has no multi-touch input; run on an iOS simulator."
    )
#endif
  }

}
