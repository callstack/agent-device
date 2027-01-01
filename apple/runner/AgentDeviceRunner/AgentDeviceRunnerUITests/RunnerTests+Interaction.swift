import XCTest
import AgentDeviceSnapshotPresentation

#if os(macOS)
import CoreGraphics
#endif

/// A runner operation refused before dispatch. The kind preserves which pre-dispatch path refused.
struct RunnerUnsupportedOperationRefusal: Error {
  enum Kind: Equatable {
    case coordinate
    case gestureNotSent
  }

  let kind: Kind
  let message: String
  let hint: String?
}

/// A synthesized gesture that failed after its events reached XCTest, so it may have run and nothing
/// may repeat it. `executeOnMainPrepared` answers it as `SYNTHESIZED_GESTURE_OUTCOME_UNKNOWN`.
struct RunnerGestureOutcomeUnknown: Error {
  let message: String
  let hint: String?
}

private struct RunnerUnsupportedOperationError: LocalizedError {
  let message: String

  var errorDescription: String? { message }
}

#if os(iOS)
/// The hit tests take a portrait-native point. The type keeps a point in the app's own orientation
/// from being passed by mistake.
extension RunnerAXSnapshotBridge {
  static func processIdentifierOfElement(at point: SurfacePoint<NativeDigitizerSpace>) -> Int {
    __processIdentifierOfElement(at: point.point)
  }

  static func touchReceiverChain(
    at point: SurfacePoint<NativeDigitizerSpace>, targetFrame: CGRect, appProcessID: Int
  ) -> [[String: Any]]? {
    __touchReceiverChain(at: point.point, targetFrame: targetFrame, appProcessID: appProcessID)
  }

  static func focusedInput(
    in container: Any, at points: [SurfacePoint<NativeDigitizerSpace>], before deadline: Date
  ) -> XCUIElementSnapshot? {
    __focusedInput(in: container, at: points.map { NSValue(cgPoint: $0.point) }, before: deadline)
  }
}
#endif

extension RunnerTests {
  /// How a planned gesture reaches the device, with the one-pointer motion schedule that route runs.
  enum PlannedGestureExecution: Equatable {
    case fastSwipe
    /// `schedule` is the plan's profile for one pointer, and nil for several contacts.
    case sampled(schedule: String?)
#if os(iOS) && targetEnvironment(simulator)
    /// One HID touch marked as a screen-edge swipe, which only a simulator can dispatch.
    case screenEdgeTouch
#endif

    /// The schedule the response reports as `executionProfile`; ADR 0013 names each one.
    var schedule: String? {
      switch self {
      case .fastSwipe:
        return "endpoint-hold"
      case .sampled(let schedule):
        return schedule
#if os(iOS) && targetEnvironment(simulator)
      case .screenEdgeTouch:
        return "edge-ease-in"
#endif
      }
    }
  }

  enum SynthesizedDragProfile: Equatable {
    case defaultScroll
    case controlledScroll
    case fastSwipe
  }

  func scrollDragProfile(
    releaseBehavior: ScrollReleaseBehavior?
  ) -> SynthesizedDragProfile {
    switch releaseBehavior {
    case .controlled: return .controlledScroll
    case .inertial: return .fastSwipe
    case nil: return .defaultScroll
    }
  }

  struct TouchVisualizationFrame {
    let x: Double
    let y: Double
    let referenceWidth: Double
    let referenceHeight: Double
  }

  struct DragVisualizationFrame {
    let x: Double
    let y: Double
    let x2: Double
    let y2: Double
    let referenceWidth: Double
    let referenceHeight: Double
  }

  struct DragPoints {
    let x: Double
    let y: Double
    let x2: Double
    let y2: Double
  }

  struct SynthesizedDragPlan {
    let points: DragPoints
    let context: SynthesizedCoordinateContext

  }

  struct SelectorElementMatch {
    let element: XCUIElement?
    let isAmbiguous: Bool
    let usedNonHittableFallback: Bool
  }

#if os(iOS)
  /// Whether a touch reached the device. `.notSent` refused before any touch-down; `.interrupted`
  /// began a contact that did not complete.
  enum TouchDispatch {
    case sent
    case notSent(message: String, hint: String?)
    case interrupted(message: String, hint: String?)

    /// A synthesized gesture's result: no failure is `.sent`; a failure before the record was handed
    /// to XCTest touched nothing; one after it may have run.
    init(synthesisFailure failure: String?, dispatched: Bool) {
      guard let failure else {
        self = .sent
        return
      }
      self = dispatched ? .interrupted(message: failure, hint: nil) : .notSent(message: failure, hint: nil)
    }

  }

  /// A gesture resolved up to its touch, so the time between the sample taken just before it and its
  /// contact holds only the contact. `.notSent` refused before anything was sent.
  enum PreparedTouch {
    case ready(@MainActor () throws -> TouchDispatch)
    case notSent(message: String, hint: String?)

    /// A refusal raised before any touch: an unsupported surface, or a synthesis refusal before
    /// hand-off. Either way nothing was sent. The switch is exhaustive, so a new refusal case must be
    /// handled here at compile time instead of trapping at run time.
    init(notSent refusal: RunnerInteractionOutcome) {
      switch refusal {
      case .performed:
        preconditionFailure("a performed gesture is not a refusal before dispatch")
      case .unsupported(let message, let hint), .notDispatched(let message, let hint):
        self = .notSent(message: message, hint: hint)
      }
    }
  }

  /// The left-edge back swipe across the context's screen route, resolved up to its contact. A
  /// simulator sends it as one edge-masked touch at `backSwipeEndpoints`; a device has no such touch
  /// and takes `prepareDeviceBackFling`.
  @MainActor
  func prepareBackGesture(app: XCUIApplication, context: SynthesizedCoordinateContext) throws -> PreparedTouch {
#if targetEnvironment(simulator)
    return try prepareScreenEdgeBackSwipe(app: app, surface: context.geometry.windowOnScreen.rect)
#else
    return try prepareDeviceBackFling(app: app, context: context)
#endif
  }

  /// A one-pointer fling from `start` to `end` across `surface`, shaped as the host planner shapes
  /// one; `contactOrigin` asks for a screen-edge touch.
  static func backFlingPlan(
    from start: CGPoint,
    to end: CGPoint,
    durationMs: Double,
    across surface: CGRect,
    contactOrigin: String?
  ) -> RunnerGesturePlan {
    RunnerGesturePlan(
      topology: "single",
      intent: "fling",
      executionProfile: "endpoint-hold",
      contactOrigin: contactOrigin,
      durationMs: durationMs,
      viewport: RunnerGestureViewport(
        x: Double(surface.minX), y: Double(surface.minY),
        width: Double(surface.width), height: Double(surface.height)
      ),
      pointers: [
        RunnerGesturePointer(pointerId: 0, samples: [
          RunnerGestureSample(offsetMs: 0, point: RunnerGesturePoint(x: Double(start.x), y: Double(start.y))),
          RunnerGestureSample(offsetMs: durationMs, point: RunnerGesturePoint(x: Double(end.x), y: Double(end.y))),
        ]),
      ]
    )
  }

  /// The back gesture a device takes: a hold-free 200 ms fling from 2 pt inside the leading edge to
  /// 0.9 of the width at mid-height, synthesized on the context's screen route, so it is safe on a
  /// tree XCTest cannot serialize (#4221). On an iPhone 17 Pro it popped Settings > General and a header-less React Native
  /// screen 5 times in 5 each, where XCTest's press-and-drag, which holds at the edge for at least
  /// 0.1 s and then moves at 500 px/s, missed 2 in 10. The plan and every tree and window read it
  /// needs are resolved here, so the returned dispatch runs only the fling.
  static let deviceBackFlingDurationMs = 200.0

  @MainActor
  func prepareDeviceBackFling(app: XCUIApplication, context: SynthesizedCoordinateContext) throws -> PreparedTouch {
    let surface = context.geometry.windowOnScreen.rect
    let plan = Self.backFlingPlan(
      from: CGPoint(x: surface.minX + 2, y: surface.midY),
      to: CGPoint(x: surface.minX + surface.width * 0.9, y: surface.midY),
      durationMs: Self.deviceBackFlingDurationMs,
      across: surface,
      contactOrigin: nil
    )
    let planned: NativePlannedGesture
    switch try nativePlannedGesture(app: app, plan: plan, gesture: "back drag") {
    case .resolved(let resolved): planned = resolved
    case .refused(let outcome): return PreparedTouch(notSent: outcome)
    }
    return .ready {
      var dispatched: ObjCBool = false
      let failure = RunnerSynthesizedGesture.synthesizeGesture(
        withApplication: app,
        resolvedWindow: planned.context.dispatchWindow,
        interfaceOrientation: planned.orientation,
        pointerSamples: planned.pointerSamples,
        dispatched: &dispatched
      )
      return TouchDispatch(synthesisFailure: failure, dispatched: dispatched.boolValue)
    }
  }
#endif

  @MainActor
  func performAppSwitcherGesture(app: XCUIApplication) throws {
    if pressTvRemote(.home) {
      sleepFor(resolveTvRemoteDoublePressDelay())
      _ = pressTvRemote(.home)
      return
    }
    try performCoordinateAppSwitcherGesture(app: app)
  }

  @MainActor
  private func performCoordinateAppSwitcherGesture(app: XCUIApplication) throws {
#if !os(tvOS)
    let centerline = try screenCenterline(app: app)
    // The system gesture is a swipe from the very edge that pauses before lifting. Holding at the
    // edge first leaves the app in front on physical devices, and so does starting at 0.99 on an
    // iPhone. A swipe that ends at 0.7 only shows the Dock on an iPad in landscape.
    centerline(0.999)
      .press(forDuration: 0.05, thenDragTo: centerline(0.5), withVelocity: .default, thenHoldForDuration: 0.6)
#endif
  }

  func pressHomeButton() {
#if os(macOS)
    return
#else
    if pressTvRemote(.home) {
      return
    }
    XCUIDevice.shared.press(.home)
#endif
  }

#if os(watchOS)
  static let actionButtonUnavailableHint = "The Action Button is on Apple Watch Ultra. Open an Apple Watch Ultra simulator."
#else
  static let actionButtonUnavailableHint = "The Action Button is on iPhone 15 Pro and later and iPad Pro (M4) and later. Assign a Shortcut or App Intent to it in Settings > Action Button."
#endif

  /// Presses the iPhone Action Button, returning false when this device cannot express the press.
  ///
  /// `XCUIDevice.press(_:)` has no hold-duration overload, so a single press is the whole gesture
  /// this API can express. `hasHardwareButton(.action)` is what separates a model with the button
  /// from one without, and both it and `Button.action` need iOS 16 while the deployment target is
  /// lower, so an older system refuses rather than pressing a control that cannot exist there.
  @discardableResult
  func pressActionButton() -> Bool {
#if os(iOS) || os(watchOS)
    guard #available(iOS 16.0, watchOS 9.0, *) else { return false }
    guard XCUIDevice.shared.hasHardwareButton(.action) else { return false }
    XCUIDevice.shared.press(.action)
    return true
#else
    return false
#endif
  }

  /// Presses a physical volume key once, returning false when this target cannot express the press.
  ///
  /// `XCUIDevice.press(_:)` declares `.volumeUp` and `.volumeDown` unavailable to simulator
  /// builds (`XCUI_SIMULATOR_UNAVAILABLE` in the XCUITest header), so the press compiles only for
  /// a physical-device build; a simulator target refuses rather than pressing a control that
  /// does not exist there. Every iPhone and iPad carries a volume key, so no per-model probe is
  /// needed the way the Action Button needs `hasHardwareButton(.action)`.
  @discardableResult
  func pressVolumeButton(_ button: CommandType) -> Bool {
#if os(iOS) && !targetEnvironment(simulator)
    switch button {
    case .volumeUp:
      XCUIDevice.shared.press(.volumeUp)
      return true
    case .volumeDown:
      XCUIDevice.shared.press(.volumeDown)
      return true
    default:
      return false
    }
#else
    return false
#endif
  }

  /// The `wait text` rule for native `findText`, pinned to `contracts/fixtures/wait-text-policy.json`.
  /// An enabled text-entry element's value is typed content unless it is the placeholder, so such
  /// an element matches only by identifier or by a label that is not its value. The types are the
  /// ones the snapshot marks editable.
  static func findTextPredicate(_ text: String) -> NSPredicate {
    let editableTypes = [
      XCUIElement.ElementType.textField,
      .secureTextField,
      .searchField,
      .textView,
    ].map(\.rawValue)
    let typed = NSPredicate(
      format: "elementType IN %@ AND enabled == YES AND value != placeholderValue",
      editableTypes
    )
    return NSCompoundPredicate(orPredicateWithSubpredicates: [
      NSPredicate(format: "identifier CONTAINS[c] %@", text),
      NSCompoundPredicate(andPredicateWithSubpredicates: [
        NSCompoundPredicate(notPredicateWithSubpredicate: typed),
        NSPredicate(format: "label CONTAINS[c] %@ OR value CONTAINS[c] %@", text, text),
      ]),
      NSCompoundPredicate(andPredicateWithSubpredicates: [
        typed,
        NSPredicate(format: "label CONTAINS[c] %@ AND label != value", text),
      ]),
    ])
  }

  func findElement(app: XCUIApplication, text: String) throws -> XCUIElement? {
    let predicate = Self.findTextPredicate(text)
    return try elementQueries(app: app, matching: .any)
      .lazy
      .map { $0.matching(predicate).firstMatch }
      .first { $0.exists }
  }

  func findElement(
    app: XCUIApplication,
    selectorKey: String,
    selectorValue: String,
    allowNonHittableFallback: Bool = false,
    expectedPoint: CGPoint? = nil,
    rawMatchPolicy: DirectSelectorRawMatchPolicy = .rejectDistinctMatches
  ) throws -> SelectorElementMatch {
    let value = selectorValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty else {
      return SelectorElementMatch(element: nil, isAmbiguous: false, usedNonHittableFallback: false)
    }
    guard let predicate = Self.selectorPredicate(key: selectorKey, value: value) else {
      return SelectorElementMatch(element: nil, isAmbiguous: false, usedNonHittableFallback: false)
    }

    let matches = try elementQueries(app: app, matching: .any)
      .flatMap { $0.matching(predicate).allElementsBoundByIndex }
      .filter(\.exists)
    let facts = try matches.map { element in
      let isHittable = element.isHittable
      let containsExpectedPoint = expectedPoint.map(element.frame.contains) ?? true
      return SelectorCandidateFacts(
        isHittable: isHittable,
        hasTappableFrame: allowNonHittableFallback && !isHittable && containsExpectedPoint
          ? try hasTappableFrame(app: app, element: element) : false,
        containsExpectedPoint: containsExpectedPoint
      )
    }
    switch classifyDirectSelectorCandidates(
      facts,
      allowNonHittableFallback: allowNonHittableFallback,
      filtersByExpectedPoint: expectedPoint != nil,
      rawMatchPolicy: rawMatchPolicy
    ) {
    case .noMatch:
      return SelectorElementMatch(element: nil, isAmbiguous: false, usedNonHittableFallback: false)
    case .ambiguous:
      return SelectorElementMatch(element: nil, isAmbiguous: true, usedNonHittableFallback: false)
    case let .selected(index, usedNonHittableFallback):
      return SelectorElementMatch(
        element: matches[index],
        isAmbiguous: false,
        usedNonHittableFallback: usedNonHittableFallback
      )
    }
  }

  // Maestro-compat gate for the non-hittable coordinate fallback: an element
  // with no frame at all cannot be coordinate-tapped, otherwise the decision
  // is the shared TapPointPolicy center-in-frame rule (golden parity table
  // with the TS twin). app.frame is the frame source here — replay taps
  // resolved bounds Maestro-style, so the union frame is intentional. A
  // lit-panel request uses its booked window, because app.frame names one
  // panel (ADR 0025).
  private func hasTappableFrame(app: XCUIApplication, element: XCUIElement) throws -> Bool {
    let windowFrame = try requestLitPanel == nil
      ? readableAppFrame(app: app)
      : requireRequestLitPanelSurface(app: app).geometry.windowOnScreen.rect
    let frame = element.frame
    if frame.isEmpty {
      return false
    }
    return TapPointPolicy.isAllowed(elementFrame: frame, windowFrame: windowFrame)
  }

  // The tappable on-screen viewport. app.frame is unsuitable: it unions
  // transformed subtrees, so a closed drawer at negative x inflates it and
  // out-of-window coordinates still pass containment. Falls back to app.frame
  // when no window frame is readable.
  /// The app window interactions and captures are booked against: the first window the app
  /// reports with a non-empty frame, and no window at all when none qualifies. The viewport,
  /// the interaction anchor, and the synthesized reference frame all resolve through here, so a
  /// fold, a sheet, or a rotation moves every consumer to the same window in the same pass.
  /// Synthesized gestures route their display ID through the returned window so the record's
  /// display can never name a different window than the one the reference frame was measured on.
  ///
  /// Stops at the first qualifying window. Reading a window that will be discarded is not free: a
  /// transient candidate that disappears between its `exists` answer and its `frame` fetch makes
  /// XCTest record an issue, and an issue `record(_:)` does not mute ends the runner session
  /// (`apple/runner/README.md` "XCTest accessibility channel policy", ADR 0005, #2995).
  ///
  /// The read that remains is not atomic: a window vanishing while it is the one being resolved still
  /// records, and the chosen window is read again on its way to a display ID
  /// (`RunnerResolveWindowDisplayID`).
  ///
  /// Without a window the frame is the app's own, from the held `heldAppFrame` read, and empty when
  /// that does not read either. A coordinate gesture resolves through `resolveCoordinateWindow`
  /// instead, which refuses there.
  func resolveRunnerWindow(app: XCUIApplication) throws -> (window: XCUIElement?, frame: CGRect) {
    try resolveRunnerWindow(app: app) { heldAppFrame(app: $0) ?? .zero }
  }

  /// `resolveRunnerWindow` for a coordinate gesture: without a window it reads the app frame through
  /// `readableAppFrame`, so a tree that answers neither refuses the gesture.
  func resolveCoordinateWindow(app: XCUIApplication) throws -> (window: XCUIElement?, frame: CGRect) {
    try resolveRunnerWindow(app: app, appFrame: readableAppFrame)
  }

  private func resolveRunnerWindow(
    app: XCUIApplication,
    appFrame: (XCUIApplication) throws -> CGRect
  ) throws -> (window: XCUIElement?, frame: CGRect) {
    if requestLitPanel != nil {
      let booked = try requireRequestLitPanelSurface(app: app)
      return (booked.window, booked.geometry.windowOnScreen.rect)
    }
    guard let resolved = resolveRunnerWindowElement(app: app) else { return (nil, try appFrame(app)) }
    return (resolved.window, resolved.frame)
  }

  /// The app's own frame, or nil where it does not read. On iOS the read is held inside an issue
  /// scope: on a tree XCTest cannot snapshot it fails after its retries, and an unheld issue ends the
  /// runner test. A read that records an issue or leaves a non-finite frame (the infinite point XCTest
  /// would anchor on) is nil; a finite empty frame reads. Every iOS read of the app frame goes through
  /// here.
  func heldAppFrame(app: XCUIApplication) -> CGRect? {
#if os(iOS)
    var frame = CGRect.null
    let held = holdingRecordedIssues { frame = app.frame }
    let finite = !frame.isNull && !frame.isInfinite
      && frame.minX.isFinite && frame.minY.isFinite && frame.maxX.isFinite && frame.maxY.isFinite
    guard held.issues.isEmpty, held.exceptionMessage == nil, finite else { return nil }
    return frame
#else
    return app.frame
#endif
  }

  /// The app frame a coordinate gesture decides on: `heldAppFrame`, throwing a coordinate
  /// refusal where it does not read.
  func readableAppFrame(app: XCUIApplication) throws -> CGRect {
#if os(iOS)
    guard let frame = heldAppFrame(app: app) else { throw unreadableTreeRefusal }
    return frame
#else
    return app.frame
#endif
  }

  /// The app's first window with a usable frame, or nil. Unlike `resolveRunnerWindow` it never falls
  /// back to `app.frame`: when the windows query fails because XCTest cannot serialize the app's
  /// tree, that read fails the same way after XCTest's own retries (about 2s on Bluesky's feed).
  func resolveRunnerWindowElement(app: XCUIApplication) -> (window: XCUIElement, frame: CGRect)? {
    if requestLitPanel != nil {
      guard bookRequestLitPanelSurface(app: app) == nil, let booked = litPanelState.surface else { return nil }
      return (booked.window, booked.geometry.windowOnScreen.rect)
    }
    for window in app.windows.allElementsBoundByIndex where window.exists {
      let frame = window.frame
      if !frame.isEmpty {
        return (window, frame)
      }
    }
    return nil
  }

  func onScreenWindowFrame(app: XCUIApplication) throws -> CGRect {
    try resolveRunnerWindow(app: app).frame
  }

  static func selectorPredicate(key: String, value: String) -> NSPredicate? {
    switch key {
    case "id":
      return NSPredicate(format: "identifier ==[c] %@", value)
    case "label":
      return NSPredicate(format: "label ==[c] %@", value)
    case "value":
      return NSPredicate(format: "value ==[c] %@", value)
    case "text":
      return NSPredicate(format: "label ==[c] %@ OR identifier ==[c] %@ OR value ==[c] %@", value, value, value)
    default:
      return nil
    }
  }

  /// The pre-dispatch hittability read: every raw match is counted (hittable or not, unlike
  /// `queryElement`'s hittable preference), and only a single match is read, for `isHittable` and
  /// its frame, with none of `queryElement`'s other properties. The daemon treats any other count
  /// as unknown, so a duplicate label can never describe a different element.
  func probeElementHittability(app: XCUIApplication, selectorKey: String, selectorValue: String) throws -> Response {
    let value = selectorValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, let predicate = Self.selectorPredicate(key: selectorKey, value: value) else {
      return Response(ok: true, data: DataPayload(found: false, matchCount: 0))
    }
    let matches = try elementQueries(app: app, matching: .any)
      .flatMap { $0.matching(predicate).allElementsBoundByIndex }
      .filter(\.exists)
    guard matches.count == 1, let element = matches.first else {
      return Response(ok: true, data: DataPayload(found: !matches.isEmpty, matchCount: matches.count))
    }
    return Response(
      ok: true,
      data: DataPayload(
        found: true,
        matchCount: 1,
        hittable: element.isHittable,
        rect: SnapshotRect(element.frame)
      )
    )
  }

  /// The pre-dispatch touch receiver read: what testmanagerd hit-tests at the tap point, walked up
  /// to the first element that holds the target's frame, plus a bounded parent run past an unnamed
  /// such element (#5533). Snapshot rects and tap points are in the app's
  /// space and the hit test takes a portrait-native screen point, so the point and the frame box turn
  /// with the app, and the read is measured only while the app fills the screen.
  @MainActor
  func probeTouchReceiver(app: XCUIApplication, point: CGPoint, targetFrame: CGRect) -> Response {
#if os(iOS)
    var evidence = RunnerFullScreenEvidence.unknown
    let fullScreenFrame = Self.fullScreenFrame(
      of: app,
      soleScreenSize: { commandSoleScreenSize() },
      evidence: &evidence
    )
    if let read = Self.unmeasuredTouchReceiverRead(fullScreenFrame: fullScreenFrame, evidence: evidence) {
      return Response(ok: true, data: DataPayload(receiverRead: read))
    }
    let appPid = Self.processIdentifier(of: app) ?? 0
    let interfaceOrientation = capturedInterfaceOrientation(app: app)
    let screen = Self.screenGeometry(
      portraitSize: fullScreenFrame.size, interfaceOrientation: interfaceOrientation)
    if let chain = RunnerAXSnapshotBridge.touchReceiverChain(
      at: screen.digitizerPoint(from: SurfacePoint(point)),
      targetFrame: targetFrame,
      appProcessID: appPid
    ), let reading = Self.normalizedTouchReceiverReading(
      chain,
      targetFrame: targetFrame,
      viewport: .reported(box: screen.digitizerBasis.rect, interfaceOrientation: interfaceOrientation)
    ) {
      return Response(
        ok: true,
        data: DataPayload(
          receiverRead: "measured",
          receiverChain: reading.chain,
          receiverPastCover: reading.pastCover.isEmpty ? nil : reading.pastCover
        )
      )
    }
#endif
    return Response(ok: true, data: DataPayload(receiverRead: "failed"))
  }

  /// The whole screen as a surface turned to `interfaceOrientation` sees it. The hit test takes a
  /// portrait-native point, so every point sent to it is turned with this geometry. An unknown
  /// orientation reads as portrait.
  static func screenGeometry(portraitSize size: CGSize, interfaceOrientation: Int) -> SurfaceGeometry {
    return SurfaceGeometry(
      windowOnScreen: SurfaceRect(
        SurfaceGeometry.panelFrame(nativeSize: size, orientation: interfaceOrientation)
          ?? CGRect(origin: .zero, size: size)),
      panelNativeSize: size,
      orientation: interfaceOrientation
    )
  }

  /// Normalizes a hit-first `touchReceiver` chain through `SnapshotGeometrySpace.normalized` so
  /// remote elements are compared in the same screen space as the published target rect, then
  /// splits it after the first normalized frame that holds `targetFrame` and is larger than it. What
  /// follows an unnamed cover is the parent run past it (#5533); a named cover has none.
  static func normalizedTouchReceiverReading(
    _ chain: [[String: Any]],
    targetFrame: CGRect,
    viewport: SnapshotViewport
  ) -> (chain: [TouchReceiverElementPayload], pastCover: [TouchReceiverElementPayload])? {
    if chain.isEmpty { return ([], []) }
    let decoded = chain.compactMap(TouchReceiverElementPayload.init)
    guard decoded.count == chain.count else { return nil }
    let rawNodes = chain.reversed().enumerated().map { position, entry -> RawAXNode in
      let element = decoded[decoded.count - 1 - position]
      let publishedType = (entry["automationType"] as? NSNumber).map {
        Self.elementTypeNamesByRawValue[$0.uintValue] ?? "Element(\($0.uintValue))"
      } ?? ""
      return RawAXNode(
        index: position,
        type: publishedType,
        label: element.label,
        identifier: element.identifier,
        value: nil,
        rect: element.rect,
        enabled: true,
        focused: nil,
        selected: nil,
        hittable: nil,
        depth: position,
        parentIndex: position == 0 ? nil : position - 1,
        hiddenContentAbove: nil,
        hiddenContentBelow: nil,
        isRemote: (entry["isRemote"] as? Bool) == true
      )
    }
    let normalized = SnapshotGeometrySpace.normalized(nodes: rawNodes, viewport: viewport)
    let tolerance: CGFloat = 1.0
    var result: [TouchReceiverElementPayload] = []
    result.reserveCapacity(decoded.count)
    var cover: Int?
    for (element, node) in zip(decoded, normalized.reversed()) {
      let dx = node.rect.x - element.rect.x
      let dy = node.rect.y - element.rect.y
      let shiftedContainer = element.virtualContainer.flatMap { container -> TouchReceiverVirtualContainerPayload? in
        let rect = SnapshotRect(
          x: container.rect.x + dx,
          y: container.rect.y + dy,
          width: container.rect.width,
          height: container.rect.height
        )
        guard rect.cgRect.insetBy(dx: -tolerance, dy: -tolerance).contains(targetFrame) else {
          return nil
        }
        return TouchReceiverVirtualContainerPayload(identifier: container.identifier, rect: rect)
      }
      result.append(
        TouchReceiverElementPayload(
          identifier: element.identifier,
          label: element.label,
          rect: node.rect,
          virtualContainer: shiftedContainer,
          isElement: element.isElement,
          type: node.type.isEmpty ? nil : node.type
        )
      )
      if cover == nil, frameHoldsLargerThan(node.rect.cgRect, targetFrame: targetFrame, tolerance: tolerance) {
        cover = result.count - 1
      }
    }
    guard let cover else { return (result, []) }
    let chain = Array(result[...cover])
    guard !RunnerAXSnapshotBridge.hasNormalizedText(result[cover].identifier),
      !RunnerAXSnapshotBridge.hasNormalizedText(result[cover].label)
    else { return (chain, []) }
    // A remote walk reads to the root, so apply the bridge's bound here.
    return (chain, Array(result[(cover + 1)...].prefix(Int(RunnerAXTouchReceiverPastCoverReads))))
  }

  private static func frameHoldsLargerThan(
    _ frame: CGRect,
    targetFrame: CGRect,
    tolerance: CGFloat
  ) -> Bool {
    guard frame.insetBy(dx: -tolerance, dy: -tolerance).contains(targetFrame) else {
      return false
    }
    return abs(frame.minX - targetFrame.minX) > tolerance
      || abs(frame.minY - targetFrame.minY) > tolerance
      || abs(frame.maxX - targetFrame.maxX) > tolerance
      || abs(frame.maxY - targetFrame.maxY) > tolerance
  }

  /// The touch receiver read that answers without a hit test, or nil when the app fills the screen.
  /// Evidence that the app does not fill the screen answers `windowed`. A proof that failed answers
  /// `failed`, so the press refuses instead of dispatching unchecked.
  static func unmeasuredTouchReceiverRead(
    fullScreenFrame: CGRect,
    evidence: RunnerFullScreenEvidence
  ) -> String? {
    guard fullScreenFrame.isNull else { return nil }
    return evidence == .unknown ? "failed" : "windowed"
  }

  func queryElement(app: XCUIApplication, selectorKey: String, selectorValue: String) throws -> Response {
    // querySelector is a read — it backs get/is/wait and the offscreen-refusal
    // double-check, none of which mutate. The fail-closed raw-match rule exists
    // to stop a mutation acting on an unseen duplicate; applying it here would
    // instead turn a decorative non-hittable duplicate into an AMBIGUOUS_MATCH
    // for readers that previously resolved the hittable element.
    let match = try findElement(
      app: app,
      selectorKey: selectorKey,
      selectorValue: selectorValue,
      rawMatchPolicy: .preferHittableMatch
    )
    if match.isAmbiguous {
      return Response(ok: false, error: ErrorPayload(code: RunnerWireErrorCode.ambiguousMatch, message: "selector matched multiple elements"))
    }
    guard let element = match.element else {
      return Response(ok: true, data: DataPayload(found: false, nodes: []))
    }

    let label = element.label.trimmingCharacters(in: .whitespacesAndNewlines)
    let identifier = element.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
    let valueText = String(describing: element.value ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let node = SnapshotPresentation.singleElementRead(
      RawAXNode(
        index: 0,
        type: elementTypeName(element.elementType),
        label: label.isEmpty ? nil : label,
        identifier: identifier.isEmpty ? nil : identifier,
        value: valueText.isEmpty ? nil : valueText,
        rect: SnapshotRect(element.frame),
        enabled: element.isEnabled,
        focused: nil,
        selected: element.isSelected ? true : nil,
        hittable: element.isHittable,
        depth: 0,
        parentIndex: nil,
        hiddenContentAbove: nil,
        hiddenContentBelow: nil
      )
    )
    return Response(
      ok: true,
      data: DataPayload(
        text: readableText(for: element),
        found: true,
        nodes: [node]
      )
    )
  }

  /// Shared ordering for point-hit candidates: smallest area wins, then top-to-bottom,
  /// left-to-right, then stable element-type order for ties.
  func smallestElementFirst(_ left: any XCUIElementAttributes, _ right: any XCUIElementAttributes) -> Bool {
    let leftArea = max(1, left.frame.width * left.frame.height)
    let rightArea = max(1, right.frame.width * right.frame.height)
    if leftArea != rightArea {
      return leftArea < rightArea
    }
    if left.frame.minY != right.frame.minY {
      return left.frame.minY < right.frame.minY
    }
    if left.frame.minX != right.frame.minX {
      return left.frame.minX < right.frame.minX
    }
    return left.elementType.rawValue < right.elementType.rawValue
  }

  func readTextAt(app: XCUIApplication, x: Double, y: Double) throws -> String? {
    let point = CGPoint(x: x, y: y)
    let textInputCandidates = try textInputCandidatesAt(app: app, point: point, contentTranslation: liveContentTranslation(app: app))
      .map(\.element)
    for element in textInputCandidates where prefersExpandedTextRead(element) {
      if let text = readableText(for: element) {
        return text
      }
    }

    let candidates = try elementQueries(app: app, matching: .any)
      .flatMap { $0.allElementsBoundByIndex }
      .filter { element in
        element.exists && !element.frame.isEmpty && element.frame.contains(point)
      }
      .sorted { smallestElementFirst($0, $1) }

    for element in candidates where prefersExpandedTextRead(element) {
      if let text = readableText(for: element) {
        return text
      }
    }
    for element in candidates {
      if let text = readableText(for: element) {
        return text
      }
    }
    return nil
  }

  private func readableText(for element: XCUIElement) -> String? {
    let label = element.label.trimmingCharacters(in: .whitespacesAndNewlines)
    let identifier = element.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
    let valueText = String(describing: element.value ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    switch element.elementType {
    case .textField, .secureTextField, .searchField, .textView:
      if !valueText.isEmpty { return valueText }
      if !label.isEmpty { return label }
      return identifier.isEmpty ? nil : identifier
    default:
      if !label.isEmpty { return label }
      if !valueText.isEmpty { return valueText }
      return identifier.isEmpty ? nil : identifier
    }
  }

  private func prefersExpandedTextRead(_ element: XCUIElement) -> Bool {
    switch element.elementType {
    case .textField, .secureTextField, .searchField, .textView:
      return true
    default:
      return false
    }
  }

  /// `context` is this call's own windows read when the caller already holds one, so a command
  /// reads the tree's window once.
  func tapAt(
    app: XCUIApplication,
    x: Double,
    y: Double,
    context: SynthesizedCoordinateContext? = nil
  ) throws -> RunnerInteractionOutcome {
    if let outcome = selectFocusedTvElement(app: app, point: CGPoint(x: x, y: y), action: "tap") {
      return outcome
    }
#if os(iOS)
    return try runOnMainActor({ try tapAtScreenPoint(app: app, x: x, y: y, context: context) }).get()
#else
    return try performCoordinateTap(app: app, x: x, y: y)
#endif
  }

#if os(iOS)
  /// An XCTest coordinate resolves its anchor through the application's accessibility snapshot.
  /// On a tree XCTest cannot serialize (a deep React Native screen) that read fails, XCTest records
  /// an issue that ends the runner test, and the infinite point it leaves raises an exception.
  /// This call's own windows read decides: a tree that answers takes the XCTest coordinate tap,
  /// one that does not is synthesized at the screen point, and a synthesis that cannot run throws
  /// instead of reaching the XCTest coordinate.
  @MainActor
  private func tapAtScreenPoint(
    app: XCUIApplication,
    x: Double,
    y: Double,
    context: SynthesizedCoordinateContext?
  ) throws -> RunnerInteractionOutcome {
    guard let context = try context ?? synthesizedCoordinateContext(app: app) else {
      // No window and no sole screen: the tree is unreadable only when the app's own frame is too.
      _ = try readableAppFrame(app: app)
      return try performCoordinateTap(app: app, x: x, y: y, treeProven: true)
    }
    guard context.treeUnreadable else {
      return try performCoordinateTap(app: app, x: x, y: y, treeProven: true)
    }
    switch try performSynthesizedTapGesture(app: app, x: x, y: y, context: context) {
    case .performed:
      return .performed
    case .refused(_, let refusal):
      let text = refusal.refusalText
      throw RunnerUnsupportedOperationRefusal(kind: .coordinate, message: text?.message ?? "synthesized tap refused", hint: text?.hint)
    }
  }

  var unreadableTreeRefusal: RunnerUnsupportedOperationRefusal {
    RunnerUnsupportedOperationRefusal(
      kind: .coordinate,
      message: "XCTest cannot anchor a coordinate gesture: the app's accessibility tree answered no window and no frame",
      hint: "XCTest cannot snapshot this app's accessibility tree, so the runner dispatched nothing. Retry on a shallower screen, or run snapshot -i and act on a ref once its capture reads back."
    )
  }

  /// The element an XCTest coordinate gesture anchors on: the resolved window, or the app itself
  /// where no window answers but the app's own frame does. When neither reads, the tree is
  /// unreadable and the gesture refuses. Every iOS XCUICoordinate that does not come with a proven
  /// tree resolves through here, and the app frame reads only through `readableAppFrame`.
  private func requireReadableTreeAnchor(app: XCUIApplication) throws -> XCUIElement {
    if requestLitPanel != nil {
      return try requireRequestLitPanelSurface(app: app).window
    }
    if let resolved = resolveRunnerWindowElement(app: app) {
      return resolved.window
    }
    _ = try readableAppFrame(app: app)
    return app
  }
#endif

  func mouseClickAt(app: XCUIApplication, x: Double, y: Double, button: String) throws {
#if os(macOS)
    let coordinate = try interactionCoordinate(app: app, x: x, y: y)
    switch button {
    case "primary":
      coordinate.click()
    case "secondary":
      coordinate.rightClick()
    case "middle":
      throw RunnerUnsupportedOperationError(message: "middle mouse button is not supported")
    default:
      throw RunnerUnsupportedOperationError(message: "unsupported mouse button: \(button)")
    }
#elseif os(tvOS)
    throw RunnerUnsupportedOperationError(message: "mouseClick is not supported on tvOS")
#else
    throw RunnerUnsupportedOperationError(message: "mouseClick is only supported on macOS")
#endif
  }

  func desktopScrollAt(
    app: XCUIApplication,
    x: Double,
    y: Double,
    direction: RunnerScrollDirection,
    pixels: Double,
    durationMs: Double?
  ) throws {
#if os(macOS)
    let events = desktopScrollWheelDeltaEvents(
      direction: direction,
      pixels: pixels,
      durationMs: durationMs
    )

    let coordinate = try interactionCoordinate(app: app, x: x, y: y)
    let interval = desktopScrollEventIntervalSeconds(durationMs: durationMs, eventCount: events.count)
    for (index, deltas) in events.enumerated() {
      // Keep desktop scrolling on XCTest's coordinate API so macOS owns wheel synthesis, natural
      // scrolling preference handling, and cursor placement instead of posting raw CGEvents.
      coordinate.scroll(
        byDeltaX: CGFloat(deltas.horizontal),
        deltaY: CGFloat(deltas.vertical)
      )
      if interval > 0 && index < events.count - 1 {
        Thread.sleep(forTimeInterval: interval)
      }
    }
#elseif os(tvOS)
    throw RunnerUnsupportedOperationError(message: "desktopScroll is not supported on tvOS")
#else
    throw RunnerUnsupportedOperationError(message: "desktopScroll is only supported on macOS")
#endif
  }

  func desktopScrollWheelDeltas(
    direction: RunnerScrollDirection,
    pixels: Double
  ) -> (vertical: Int32, horizontal: Int32) {
    let magnitude = Int32(max(1, min(Double(Int32.max), pixels.rounded())))
    switch direction {
    case .up:
      return (vertical: magnitude, horizontal: 0)
    case .down:
      return (vertical: -magnitude, horizontal: 0)
    case .left:
      return (vertical: 0, horizontal: magnitude)
    case .right:
      return (vertical: 0, horizontal: -magnitude)
    }
  }

  func desktopScrollWheelDeltaEvents(
    direction: RunnerScrollDirection,
    pixels: Double,
    durationMs: Double?
  ) -> [(vertical: Int32, horizontal: Int32)] {
    let totalDeltas = desktopScrollWheelDeltas(direction: direction, pixels: pixels)
    let magnitude = max(abs(Int(totalDeltas.vertical)), abs(Int(totalDeltas.horizontal)))
    let duration = max(0, durationMs ?? 0)
    let requestedEventCount = duration > 0 ? Int(ceil(duration / 16.0)) : 1
    let eventCount = max(1, min(magnitude, requestedEventCount))
    guard eventCount > 1 else {
      return [totalDeltas]
    }

    if totalDeltas.vertical != 0 {
      return distributeDesktopScrollDelta(totalDeltas.vertical, eventCount: eventCount)
        .map { (vertical: $0, horizontal: 0) }
    }
    return distributeDesktopScrollDelta(totalDeltas.horizontal, eventCount: eventCount)
      .map { (vertical: 0, horizontal: $0) }
  }

  func desktopScrollEventIntervalSeconds(durationMs: Double?, eventCount: Int) -> TimeInterval {
    guard let durationMs, durationMs > 0, eventCount > 1 else { return 0 }
    return (durationMs / 1000.0) / Double(eventCount - 1)
  }

  private func distributeDesktopScrollDelta(_ delta: Int32, eventCount: Int) -> [Int32] {
    let sign: Int32 = delta < 0 ? -1 : 1
    let magnitude = abs(Int(delta))
    let base = magnitude / eventCount
    let remainder = magnitude % eventCount
    return (0..<eventCount).map { index in
      sign * Int32(base + (index < remainder ? 1 : 0))
    }
  }

  func doubleTapAt(app: XCUIApplication, x: Double, y: Double) throws -> RunnerInteractionOutcome {
    if let outcome = selectFocusedTvElement(app: app, point: CGPoint(x: x, y: y), action: "double tap") {
      guard case .performed = outcome else { return outcome }
      sleepFor(0.1)
      _ = pressTvRemote(.select)
      return .performed
    }
    return try performCoordinateDoubleTap(app: app, x: x, y: y)
  }

  func longPressAt(app: XCUIApplication, x: Double, y: Double, duration: TimeInterval) throws -> RunnerInteractionOutcome {
    if let outcome = longSelectFocusedTvElement(app: app, point: CGPoint(x: x, y: y), duration: duration) {
      return outcome
    }
    return try performCoordinateLongPress(app: app, x: x, y: y, duration: duration)
  }

  func dragAt(
    app: XCUIApplication,
    x: Double,
    y: Double,
    x2: Double,
    y2: Double,
    holdDuration: TimeInterval
  ) throws -> RunnerInteractionOutcome {
    // tvOS has no coordinate drag. Preserve the direction as a focus move.
    let dx = x2 - x
    let dy = y2 - y
    let button: TvRemoteButton = abs(dx) > abs(dy)
      ? (dx > 0 ? .right : .left)
      : (dy > 0 ? .down : .up)
    if pressTvRemote(button) {
      return .performed
    }
    return try performCoordinateDrag(app: app, x: x, y: y, x2: x2, y2: y2, holdDuration: holdDuration)
  }

  private func performCoordinateTap(
    app: XCUIApplication,
    x: Double,
    y: Double,
    treeProven: Bool = false
  ) throws -> RunnerInteractionOutcome {
#if os(tvOS)
    return .unsupported(
      message: "coordinate tap is not supported on tvOS; move focus with swipe or scroll, then select the focused element",
      hint: "tvOS has no coordinate input; move focus with swipe/scroll to the target, then select it."
    )
#elseif os(macOS)
    // On macOS 27, tap() can report success without sending mouse events.
    try interactionCoordinate(app: app, x: x, y: y, treeProven: treeProven).click()
    return .performed
#else
    try interactionCoordinate(app: app, x: x, y: y, treeProven: treeProven).tap()
    return .performed
#endif
  }

  private func performCoordinateDoubleTap(app: XCUIApplication, x: Double, y: Double) throws -> RunnerInteractionOutcome {
#if os(tvOS)
    return .unsupported(
      message: "coordinate double tap is not supported on tvOS; move focus with swipe or scroll, then select the focused element",
      hint: "tvOS has no coordinate input; move focus with swipe/scroll to the target, then select it."
    )
#else
    try interactionCoordinate(app: app, x: x, y: y).doubleTap()
    return .performed
#endif
  }

  private func performCoordinateLongPress(app: XCUIApplication, x: Double, y: Double, duration: TimeInterval) throws -> RunnerInteractionOutcome {
#if os(tvOS)
    return .unsupported(
      message: "coordinate long press is not supported on tvOS; move focus with swipe or scroll, then long-select the focused element",
      hint: "tvOS has no coordinate input; move focus with swipe/scroll to the target, then long-select it."
    )
#else
    try interactionCoordinate(app: app, x: x, y: y).press(forDuration: duration)
    return .performed
#endif
  }

  private func performCoordinateDrag(
    app: XCUIApplication,
    x: Double,
    y: Double,
    x2: Double,
    y2: Double,
    holdDuration: TimeInterval
  ) throws -> RunnerInteractionOutcome {
#if os(tvOS)
    return .unsupported(
      message: "coordinate drag is not supported on tvOS",
      hint: "tvOS has no coordinate input; use remote-driven swipe/scroll to move focus instead."
    )
#else
    let start = try interactionCoordinate(app: app, x: x, y: y)
    let end = try interactionCoordinate(app: app, x: x2, y: y2, treeProven: true)
    start.press(forDuration: holdDuration, thenDragTo: end)
    return .performed
#endif
  }

#if !os(tvOS)
  /// The coordinate at a fraction of the screen's height, halfway across it. On iOS the app's tree
  /// must answer, and the screen is measured, because the edge of an iPad window that does not fill
  /// it is a resize handle. SpringBoard's frame cannot stand in: it stays portrait behind a
  /// landscape app. A foldable, or a screen that cannot be measured, uses the resolved window.
  @MainActor
  private func screenCenterline(app: XCUIApplication) throws -> (CGFloat) -> XCUICoordinate {
#if os(iOS)
    let anchor = try requireReadableTreeAnchor(app: app)
    let orientation = Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app))
    if requestLitPanel == nil, let size = soleDisplayPortraitSize(),
      let screen = Self.soleScreenReferenceFrame(portraitSize: size, interfaceOrientation: orientation)
    {
      let origin = app.coordinate(withNormalizedOffset: .zero)
      return { origin.withOffset(CGVector(dx: screen.midX, dy: screen.height * $0)) }
    }
#else
    let anchor = try resolveCoordinateWindow(app: app).window ?? app
#endif
    return { anchor.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: $0)) }
  }

  /// `treeProven` is set by a caller whose own windows read already showed the tree answers.
  private func interactionCoordinate(
    app: XCUIApplication,
    x: Double,
    y: Double,
    treeProven: Bool = false
  ) throws -> XCUICoordinate {
#if os(iOS)
    if !treeProven {
      _ = try requireReadableTreeAnchor(app: app)
    }
    // Coordinate taps, double taps, long presses, and drags anchor at the app origin, not the
    // resolved window: callers pass screen points, and `app.frame` starts at the screen origin even
    // for a placed iPad window (#3899). The first qualifying
    // window is not always the one under the finger — a SpringBoard `alert accept` can live in an
    // alert window while the wallpaper or status-bar window qualifies first, so a window-relative
    // anchor misses the button. Reference frames and the synthesized display ID still resolve
    // through `resolveRunnerWindow`. A foldable anchors at the lit panel's window instead, because
    // the app origin names the outer panel whichever one is lit.
    if requestLitPanel == nil {
      let origin = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
      return origin.withOffset(CGVector(dx: x, dy: y))
    }
    let booked = try requireRequestLitPanelSurface(app: app)
    let origin = booked.window.coordinate(withNormalizedOffset: .zero)
    let point = booked.geometry.contentPoint(from: SurfacePoint(CGPoint(x: x, y: y))).point
    return origin.withOffset(CGVector(dx: point.x, dy: point.y))
#else
    let resolved = try resolveCoordinateWindow(app: app)
    let root = resolved.window ?? app
    let origin = root.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
    let offsetX = x - Double(resolved.frame.origin.x)
    let offsetY = y - Double(resolved.frame.origin.y)
    return origin.withOffset(CGVector(dx: offsetX, dy: offsetY))
#endif
  }
#endif
}
