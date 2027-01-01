import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
  func testDesktopScrollWheelDeltasMapDirections() {
    XCTAssertEqual(desktopScrollWheelDeltas(direction: .up, pixels: 120).vertical, 120)
    XCTAssertEqual(desktopScrollWheelDeltas(direction: .down, pixels: 120).vertical, -120)
    XCTAssertEqual(desktopScrollWheelDeltas(direction: .left, pixels: 120).horizontal, 120)
    XCTAssertEqual(desktopScrollWheelDeltas(direction: .right, pixels: 120).horizontal, -120)
  }

  func testDesktopScrollWheelDeltaEventsHonorDurationAndPreservePixels() {
    let events = desktopScrollWheelDeltaEvents(direction: .down, pixels: 200, durationMs: 50)
    XCTAssertEqual(events.count, 4)
    XCTAssertEqual(events.map(\.vertical).reduce(0, +), -200)
    XCTAssertEqual(events.map(\.horizontal).reduce(0, +), 0)
    XCTAssertEqual(desktopScrollEventIntervalSeconds(durationMs: 50, eventCount: events.count), 0.05 / 3.0)
  }

  func testDesktopScrollWheelDeltaEventsKeepInstantScrollSingleEvent() {
    let events = desktopScrollWheelDeltaEvents(direction: .down, pixels: 200, durationMs: 0)
    XCTAssertEqual(events.count, 1)
    XCTAssertEqual(events.first?.vertical, -200)
  }

  func testFindTextPredicateMatchesWaitTextGoldenTable() throws {
    struct Case: Decodable {
      struct Node: Decodable {
        let editable: Bool?
        let enabled: Bool?
        let label: String?
        let value: String?
        let identifier: String?
        let placeholder: String?
      }
      let name: String
      let platform: String?
      let text: String
      let node: Node
      let expected: Bool
    }
    let fixtureURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent() // UnitTests
      .deletingLastPathComponent() // AgentDeviceRunnerUITests
      .deletingLastPathComponent() // AgentDeviceRunner
      .deletingLastPathComponent() // runner
      .deletingLastPathComponent() // apple
      .deletingLastPathComponent() // repo root
      .appendingPathComponent("contracts/fixtures/wait-text-policy.json")
    let cases = try JSONDecoder().decode([Case].self, from: Data(contentsOf: fixtureURL))
    XCTAssertFalse(cases.isEmpty, "wait text policy table must not be empty")

    let editableTypes: [XCUIElement.ElementType] = [.textField, .secureTextField, .searchField, .textView]
    // Android and web rows pin the TS twin; the runner sees Apple element types only.
    for fixture in cases where fixture.platform == nil {
      for type in fixture.node.editable == true ? editableTypes : [.staticText, .other] {
        var attributes: [String: Any] = [
          "elementType": type.rawValue,
          "enabled": fixture.node.enabled ?? true,
        ]
        attributes["label"] = fixture.node.label
        attributes["value"] = fixture.node.value
        attributes["identifier"] = fixture.node.identifier
        attributes["placeholderValue"] = fixture.node.placeholder
        XCTAssertEqual(
          Self.findTextPredicate(fixture.text).evaluate(with: attributes),
          fixture.expected,
          "\(fixture.name) (elementType \(type.rawValue))"
        )
      }
    }
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
extension RunnerTests {
  /// The simulator also opens the app switcher for a press held at 0.99 of the height and then
  /// dragged, but physical devices do not, so this checks the gesture itself.
  @MainActor
  func testAppSwitcherSwipesFromTheEdgeAndPausesBeforeLifting() throws {
    app.launch()
    defer { app.terminate() }

    let gesture = try recordedAppSwitcherSwipe()

    XCTAssertEqual(gesture.start.y, app.frame.maxY, accuracy: 2)
    XCTAssertLessThan(gesture.press, 0.1)
    XCTAssertEqual(gesture.end.y, app.frame.midY, accuracy: 1)
    XCTAssertGreaterThanOrEqual(gesture.hold, 0.5)
  }

  /// The bottom edge of a small iPad window is a resize handle, so the swipe starts at the screen's
  /// edge there. A screen reported smaller than the window, and any iPhone, keep the window.
  @MainActor
  func testAppSwitcherSwipeStartsAtTheScreenEdgeOnlyForAnIPadWindowTheScreenCovers() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window")
    app.launch()
    defer { app.terminate() }
    let screen = app.frame
    let small = CGRect(x: 40, y: 100, width: screen.width / 2, height: screen.height / 2)
    let large = screen.insetBy(dx: 10, dy: 60)
    let cases: [(name: String, idiom: UIUserInterfaceIdiom, window: CGRect, undersized: Bool, area: CGRect)] = [
      ("small iPad window", .pad, small, false, screen),
      ("undersized screen report", .pad, large, true, large),
      ("iPhone", .phone, small, false, small),
    ]
    for testCase in cases {
      let restoreDisplay = testCase.undersized ? try reportUndersizedSoleDisplay() : {}
      defer { restoreDisplay() }
      let gesture = try withIdiom(testCase.idiom, windowFrame: testCase.window) { try recordedAppSwitcherSwipe() }
      XCTAssertEqual(gesture.start.x, testCase.area.midX, accuracy: 1, testCase.name)
      XCTAssertEqual(gesture.start.y, testCase.area.maxY, accuracy: 2, testCase.name)
      XCTAssertEqual(gesture.end.y, testCase.area.midY, accuracy: 1, testCase.name)
    }
  }

  /// Runs the app switcher gesture with the press recorded instead of sent.
  @MainActor
  private func recordedAppSwitcherSwipe() throws -> (start: CGPoint, press: Double, end: CGPoint, hold: Double) {
    let selector = #selector(XCUICoordinate.press(forDuration:thenDragTo:withVelocity:thenHoldForDuration:))
    let method = try XCTUnwrap(class_getInstanceMethod(XCUICoordinate.self, selector))
    var gestures: [(start: CGPoint, press: Double, end: CGPoint, hold: Double)] = []
    let stub = imp_implementationWithBlock({ start, press, end, _, hold in
      gestures.append((start.screenPoint, press, end.screenPoint, hold))
    } as @convention(block) (XCUICoordinate, Double, XCUICoordinate, CGFloat, Double) -> Void)
    let original = method_setImplementation(method, stub)
    defer {
      method_setImplementation(method, original)
      imp_removeBlock(stub)
    }
    try performAppSwitcherGesture(app: app)
    XCTAssertEqual(gestures.count, 1)
    return try XCTUnwrap(gestures.first)
  }

  /// Runs `body` as if on a device of `idiom` whose app windows all read `windowFrame`.
  @MainActor
  private func withIdiom<Result>(
    _ idiom: UIUserInterfaceIdiom, windowFrame: CGRect, _ body: () throws -> Result
  ) throws -> Result {
    let idiomMethod = try XCTUnwrap(
      class_getInstanceMethod(UIDevice.self, #selector(getter: UIDevice.userInterfaceIdiom)))
    let frameMethod = try XCTUnwrap(
      class_getInstanceMethod(XCUIElement.self, #selector(getter: XCUIElement.frame)))
    typealias ReadFrame = @convention(c) (XCUIElement, Selector) -> CGRect
    let readFrame = unsafeBitCast(method_getImplementation(frameMethod), to: ReadFrame.self)
    let idiomStub = imp_implementationWithBlock(
      { _ in idiom.rawValue } as @convention(block) (UIDevice) -> Int)
    let frameStub = imp_implementationWithBlock({ element in
      element is XCUIApplication ? readFrame(element, #selector(getter: XCUIElement.frame)) : windowFrame
    } as @convention(block) (XCUIElement) -> CGRect)
    let originalIdiom = method_setImplementation(idiomMethod, idiomStub)
    let originalFrame = method_setImplementation(frameMethod, frameStub)
    defer {
      method_setImplementation(idiomMethod, originalIdiom)
      method_setImplementation(frameMethod, originalFrame)
      imp_removeBlock(idiomStub)
      imp_removeBlock(frameStub)
    }
    return try body()
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
  import ObjectiveC.runtime

  /// Answers `-[XCUIElement frame]` from a plan while counting the reads, so a test decides which
  /// candidates the runtime refuses and the only variable left is how many windows the resolver asked
  /// about. Installed for the duration of one test, which serial XCTest execution tolerates; the same
  /// `method_setImplementation` technique the snapshot-plan lane uses for
  /// `-[XCUIElement snapshotWithError:]`.
  private enum RunnerWindowFrameReads {
    static let usableFrame = CGRect(x: 0, y: 0, width: 402, height: 874)
    private static let lock = NSLock()
    private static var count = 0
    private static var answers: [CGRect] = []

    /// Answers the Nth read from `answers`, repeating the last one beyond its end, so every window the
    /// app reports has a reply waiting and the read count is the resolver's choice alone. A `.zero`
    /// entry is what an unmeasured window answers — `(0,0 0x0)` without raising (ADR 0025).
    static func begin(answering answers: [CGRect]) {
      lock.lock()
      count = 0
      RunnerWindowFrameReads.answers = answers
      lock.unlock()
    }

    static func recorded() -> Int {
      lock.lock()
      defer { lock.unlock() }
      return count
    }

    static func answerNextRead() -> CGRect {
      lock.lock()
      let index = count
      count += 1
      let answer = index < answers.count ? answers[index] : (answers.last ?? .zero)
      lock.unlock()
      return answer
    }
  }

  private final class RunnerWindowFrameProbe: NSObject {
    @objc var frame: CGRect {
      RunnerWindowFrameReads.answerNextRead()
    }
  }

  extension RunnerTests {
    @MainActor
    func testRunnerWindowResolutionReadsOnlyThroughTheFirstUsableWindow() throws {
      app.launchArguments = ["--agent-device-second-window"]
      app.launch()
      defer {
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
      XCTAssertEqual(
        app.windows.allElementsBoundByIndex.filter(\.exists).count,
        2,
        "the fixture must leave two live windows, or no candidate is left behind the answer"
      )

      let cases: [(name: String, frames: [CGRect], hasWindow: Bool, reads: Int)] = [
        ("first usable window", [RunnerWindowFrameReads.usableFrame], true, 1),
        ("empty first window", [.zero, RunnerWindowFrameReads.usableFrame], true, 2),
        ("all windows empty", [.zero], false, 3)
      ]
      for testCase in cases {
        RunnerWindowFrameReads.begin(answering: testCase.frames)
        let resolved = try withWindowFrameProbe { try resolveRunnerWindow(app: app) }
        XCTAssertEqual(resolved.window != nil, testCase.hasWindow, testCase.name)
        XCTAssertEqual(RunnerWindowFrameReads.recorded(), testCase.reads, testCase.name)
        XCTAssertEqual(
          resolved.frame,
          testCase.hasWindow ? RunnerWindowFrameReads.usableFrame : .zero,
          testCase.name
        )
      }
    }

    /// Runs `body` with `-[XCUIElement frame]` answered by `RunnerWindowFrameProbe`, then restores XCTest.
    private func withWindowFrameProbe<Result>(_ body: () throws -> Result) throws -> Result {
      let frameMethod = try XCTUnwrap(
        class_getInstanceMethod(XCUIElement.self, #selector(getter: XCUIElement.frame)),
        "unable to install the window frame probe"
      )
      let probeMethod = try XCTUnwrap(
        class_getInstanceMethod(RunnerWindowFrameProbe.self, #selector(getter: RunnerWindowFrameProbe.frame)),
        "unable to install the window frame probe"
      )
      let originalImplementation = method_setImplementation(frameMethod, method_getImplementation(probeMethod))
      defer { method_setImplementation(frameMethod, originalImplementation) }
      return try body()
    }

    /// A full-screen app's capture takes its viewport from the root snapshot it already holds. Each
    /// live window read resolves `app.windows` against a fresh snapshot of the whole app: on a heavy
    /// web view the list, `exists`, and `frame` reads took 7.4 s together, outlasted the viewport's
    /// 1 s slice, and left work that refused the next tap with `RUNNER_BUSY`.
    @MainActor
    func testFullScreenSnapshotViewportReadsTheWindowFromTheRootSnapshot() throws {
      app.launch()
      defer {
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
      let appWindows = app.windows.allElementsBoundByIndex.filter(\.exists).map(\.frame)
      let fullScreenWindow = Self.fullScreenWindowFrame(windowFrames: appWindows, fullScreenFrame: Self.fullScreenFrame(of: app) { MainActor.assumeIsolated { self.commandSoleScreenSize() } })
      // An iPad can place the fixture's window, which keeps the live read; an iPhone app always fills
      // the screen, so there a nil predicate is a failure, not a skip.
      try XCTSkipIf(
        fullScreenWindow == nil && UIDevice.current.userInterfaceIdiom == .pad,
        "the fixture app's window is not the full screen at the origin on this iPad"
      )
      _ = try XCTUnwrap(fullScreenWindow, "the fixture app's window is not the full screen at the origin")
      let hint = CaptureHint(
        projection: .regular,
        depth: nil,
        regularPresentedDepth: nil,
        interactiveOnly: false,
        customActions: false
      )
      RunnerWindowFrameReads.begin(answering: [RunnerWindowFrameReads.usableFrame.insetBy(dx: 10, dy: 10)])
      let context = try XCTUnwrap(try withWindowFrameProbe { try makeSnapshotTraversalContext(app: app, hint: hint) })

      let window = try XCTUnwrap(context.rootSnapshot.children.first { $0.elementType == .window })
      XCTAssertEqual(RunnerWindowFrameReads.recorded(), 0)
      XCTAssertEqual(
        context.viewport,
        .reported(box: window.frame, interfaceOrientation: capturedInterfaceOrientation(app: app))
      )
    }
  }
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
  /// Answers the application's own frame and leaves every other element to XCTest. With no
  /// `recordingTest` the application reads `appFrame`; with one, the read records the issue XCTest
  /// records when it cannot snapshot the application and leaves a null frame.
  private final class RunnerApplicationFrameProbe: NSObject {
    static var originalFrame: IMP?
    static var appFrame = CGRect.zero
    static weak var recordingTest: XCTestCase?
    @objc var frame: CGRect {
      if object_getClass(self).map({ $0.isSubclass(of: XCUIApplication.self) }) == true {
        guard let recordingTest = Self.recordingTest else { return Self.appFrame }
        recordingTest.record(
          XCTIssue(type: .assertionFailure, compactDescription: "No element snapshot found for Application 'stub'")
        )
        return .null
      }
      typealias Getter = @convention(c) (AnyObject, Selector) -> CGRect
      return unsafeBitCast(Self.originalFrame!, to: Getter.self)(self, #selector(getter: XCUIElement.frame))
    }
    @objc var isHittable: Bool { false }
  }

  extension RunnerTests {
    /// Installs `RunnerApplicationFrameProbe` (and, when asked, its non-hittable answer) until the
    /// returned closure restores XCTest.
    private func probeApplicationFrame(nonHittable: Bool = false) throws -> () -> Void {
      var selectors = [#selector(getter: XCUIElement.frame)]
      if nonHittable { selectors.append(#selector(getter: XCUIElement.isHittable)) }
      let swaps = try selectors.map { selector in
        (try XCTUnwrap(class_getInstanceMethod(XCUIElement.self, selector)),
         try XCTUnwrap(class_getInstanceMethod(RunnerApplicationFrameProbe.self, selector)))
      }
      RunnerApplicationFrameProbe.originalFrame = method_getImplementation(swaps[0].0)
      let originals = swaps.map { ($0.0, method_setImplementation($0.0, method_getImplementation($0.1))) }
      return {
        for (method, original) in originals.reversed() { method_setImplementation(method, original) }
        RunnerApplicationFrameProbe.recordingTest = nil
        RunnerApplicationFrameProbe.appFrame = .zero
      }
    }

    /// A readable window with an empty application frame keeps the touch frame anchored at the
    /// window: only a frame that does not read refuses, not one that reads empty.
    @MainActor
    func testTouchFrameWithAReadableWindowAndAnEmptyAppFrameAnchorsAtTheWindow() throws {
      app.launch()
      defer {
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      let window = try XCTUnwrap(resolveRunnerWindowElement(app: app))
      let restore = try probeApplicationFrame()
      defer { restore() }

      let frame = try resolvedTouchVisualizationFrame(app: app, x: 20, y: 30)

      XCTAssertEqual(frame.x, Double(window.frame.minX) + 20)
      XCTAssertEqual(frame.y, Double(window.frame.minY) + 30)
      XCTAssertEqual(frame.referenceWidth, Double(window.frame.width))
    }

    /// The non-hittable coordinate fallback measures a match against the application frame. On a
    /// tree XCTest cannot snapshot that read is held and refuses with the coded refusal, so the
    /// selector match records no issue.
    @MainActor
    func testNonHittableFallbackMatchOnAnUnreadableAppFrameRefusesWithoutARecordedIssue() throws {
      app.launch()
      defer {
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      let label = try XCTUnwrap(
        app.descendants(matching: .any).allElementsBoundByIndex.lazy
          .filter { $0.elementType != .application }.map(\.label).first { !$0.isEmpty },
        "the fixture must show a labeled element"
      )
      let restore = try probeApplicationFrame(nonHittable: true)
      defer { restore() }
      RunnerApplicationFrameProbe.recordingTest = self
      let failureCountBefore = currentXCTestFailureCount()

      XCTAssertThrowsError(
        try findElement(app: app, selectorKey: "label", selectorValue: label, allowNonHittableFallback: true)
      ) { XCTAssertEqual(($0 as? RunnerUnsupportedOperationRefusal)?.kind, .coordinate, "\($0)") }

      XCTAssertFalse(didRecordXCTestFailure(since: failureCountBefore))
    }
  }
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
  extension RunnerTests {
    /// Only evidence that the app does not fill the screen skips the hit test. A proof that failed
    /// refuses the press (#5367).
    func testTouchReceiverReadSkipsTheHitTestOnlyOnProofTheAppDoesNotFillTheScreen() {
      let probed = CGRect(x: 0, y: 0, width: 402, height: 874)
      let cases: [(String, RunnerFullScreenEvidence, CGSize, String?)] = [
        ("fills the screen measures", .fillsScreen, .zero, nil),
        ("unknown with the sole screen measures", .unknown, probed.size, nil),
        ("windowed skips", .windowed, .zero, "windowed"),
        ("foreign primary app skips", .notPrimaryApp, .zero, "windowed"),
        ("unknown with no sole screen fails", .unknown, .zero, "failed"),
        ("unknown with a landscape sole screen fails", .unknown, CGSize(width: 874, height: 402), "failed"),
      ]
      for (name, evidence, soleScreenSize, expected) in cases {
        let frame = RunnerFullScreenProofFrame(evidence, probed, soleScreenSize)
        XCTAssertEqual(
          Self.unmeasuredTouchReceiverRead(fullScreenFrame: frame, evidence: evidence),
          expected,
          name
        )
      }
    }

    /// The live read at a labeled element's centre answers that element within the one-second walk
    /// deadline. Each read is a bounded testmanagerd request, not the AX client's synchronous read.
    @MainActor
    func testTouchReceiverReadAtALabeledElementNamesThatElement() throws {
      try assertTouchReceiverReadNamesALabeledElement(landscape: false)
    }

    @MainActor
    func testTouchReceiverReadAtALabeledElementInARotatedAppNamesThatElement() throws {
      try XCTSkipUnless(XCUIScreen.screens.count == 1, "a foldable does not follow XCUIDevice.orientation")
      try assertTouchReceiverReadNamesALabeledElement(landscape: true)
    }

    @MainActor
    private func assertTouchReceiverReadNamesALabeledElement(landscape: Bool) throws {
      app.launch()
      defer {
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
      let label = try XCTUnwrap(
        app.descendants(matching: .any).allElementsBoundByIndex.lazy
          .filter { $0.elementType != .application && $0.elementType != .window }
          .first { !$0.label.isEmpty && $0.isHittable }?.label,
        "the fixture must show a labeled hittable element"
      )
      let restoreOrientation = landscape ? try rotateHostApp(landscape: true) : {}
      defer { restoreOrientation() }
      let element = app.descendants(matching: .any).matching(identifier: label).firstMatch
      let (response, frame, seconds) = settledTouchReceiverProbe(of: element)

      XCTAssertLessThan(seconds, 1.5)
      XCTAssertEqual(response.data?.receiverRead, "measured")
      let chain = try XCTUnwrap(response.data?.receiverChain)
      let receiver = try XCTUnwrap(chain.first { $0.label == label }, "\(chain)")
      XCTAssertEqual(receiver.rect.x, frame.minX, accuracy: 1)
      XCTAssertEqual(receiver.rect.y, frame.minY, accuracy: 1)
      XCTAssertTrue(chain.contains { $0.isElement == true }, "\(chain)")
    }

    /// Probes the centre of `element` once its frame holds still. A turning app moves its views, and
    /// an iPad app does not fill the screen until its turn ends.
    @MainActor
    private func settledTouchReceiverProbe(
      of element: XCUIElement
    ) -> (response: Response, frame: CGRect, seconds: TimeInterval) {
      let deadline = Date().addingTimeInterval(appExistenceTimeout)
      while true {
        let frame = element.frame
        let started = Date()
        let response = probeTouchReceiver(
          app: app, point: CGPoint(x: frame.midX, y: frame.midY), targetFrame: frame)
        let seconds = Date().timeIntervalSince(started)
        let settled = response.data?.receiverRead != "windowed" && element.frame == frame
        if settled || Date() >= deadline { return (response, frame, seconds) }
      }
    }

    /// Probes the centre of the cover-lab container with `identifier`: the measured chain that
    /// ends at the first element holding the target frame, the parent run past an unnamed cover,
    /// and the target frame the probe means to reach.
    @MainActor
    func measuredCoverLabReading(
      identifier: String
    ) throws -> (
      chain: [TouchReceiverElementPayload],
      pastCover: [TouchReceiverElementPayload]?,
      targetFrame: CGRect
    ) {
      let container = app.descendants(matching: .any)[identifier]
      XCTAssertTrue(container.waitForFixtureExistence(timeout: appExistenceTimeout))
      let (response, targetFrame, _) = settledTouchReceiverProbe(of: container)
      XCTAssertEqual(response.data?.receiverRead, "measured")
      return (
        try XCTUnwrap(response.data?.receiverChain),
        response.data?.receiverPastCover,
        targetFrame
      )
    }

    /// #5533: a child that overflows its container and is hidden from accessibility answers the hit
    /// test at the container's centre. The walk reports the bounded parent run past that unnamed
    /// cover apart from the chain, and the run reaches the container that carries the target's
    /// identity.
    @MainActor
    func testTouchReceiverReadPastAnOversizedHiddenChildReachesItsContainer() throws {
      app.launchArguments = ["--agent-device-cover-lab"]
      app.launch()
      defer {
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      let (chain, pastCover, targetFrame) = try measuredCoverLabReading(
        identifier: "cover-lab-descendant"
      )
      let hit = try XCTUnwrap(chain.first)
      // Explicit evidence the hit is the overflowing glyph: it holds the container's frame and is
      // larger, carries no identifier, and the run past it is nonempty.
      XCTAssertTrue(
        hit.rect.cgRect.contains(targetFrame),
        "the hit must hold the target frame: \(hit.rect)"
      )
      XCTAssertGreaterThan(hit.rect.width, targetFrame.width)
      XCTAssertGreaterThan(hit.rect.height, targetFrame.height)
      XCTAssertNil(hit.identifier, "the hit is the overflowing glyph: \(chain)")
      XCTAssertEqual(hit.isElement, false, "a hidden glyph reports that it is no accessibility element: \(chain)")
      let run = try XCTUnwrap(pastCover)
      XCTAssertFalse(run.isEmpty)
      XCTAssertEqual(chain.count, 1, "the chain keeps exactly the walk that ends at the cover: \(chain)")
      XCTAssertTrue(
        run.contains { $0.identifier == "cover-lab-descendant" && $0.isElement == true },
        "the parent run must reach the container above the glyph: \(run)"
      )
    }

    /// An accessible text inside the overflowing wrapper does not end the walk: the identified
    /// container that takes the tap sits above the wrapper.
    @MainActor
    func testTouchReceiverReadPastAnOversizedWrapperWithAccessibleTextReachesItsContainer() throws {
      app.launchArguments = ["--agent-device-cover-lab"]
      app.launch()
      defer {
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      XCTAssertTrue(app.staticTexts["Go"].waitForFixtureExistence(timeout: appExistenceTimeout))
      let response = probeTouchReceiver(
        app: app, point: CGPoint(x: 140, y: 220), targetFrame: CGRect(x: 120, y: 200, width: 40, height: 40))
      let chain = try XCTUnwrap(response.data?.receiverChain)
      XCTAssertEqual(chain.first?.label, "Go", "\(chain)")
      XCTAssertEqual(chain.first?.isElement, true, "\(chain)")
      XCTAssertEqual(chain.last?.rect, SnapshotRect(x: 117, y: 197, width: 46, height: 46), "\(chain)")
      XCTAssertEqual(response.data?.receiverPastCover?.first?.identifier, "cover-lab-text-container")
    }

    /// The same shape in a turned app: the chain and the parent run report frames in the app's space.
    @MainActor
    func testTouchReceiverReadPastAnOversizedWrapperInARotatedAppReachesItsContainer() throws {
      try XCTSkipUnless(XCUIScreen.screens.count == 1, "a foldable does not follow XCUIDevice.orientation")
      app.launchArguments = ["--agent-device-cover-lab"]
      app.launch()
      defer {
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
      let restoreOrientation = try rotateHostApp(landscape: true)
      defer { restoreOrientation() }
      let (chain, pastCover, targetFrame) = try measuredCoverLabReading(identifier: "cover-lab-text-container")
      XCTAssertEqual(chain.first?.label, "Go", "\(chain)")
      let container = try XCTUnwrap(pastCover?.first { $0.identifier == "cover-lab-text-container" }, "\(chain)")
      XCTAssertEqual(container.rect.x, targetFrame.minX, accuracy: 1)
      XCTAssertEqual(container.rect.y, targetFrame.minY, accuracy: 1)
    }

    /// The same shape under a named independent overlay: the walk ends at that named cover, so no
    /// parent run is read at all, and the press stays refused as covered.
    @MainActor
    func testTouchReceiverReadPastAnOversizedHiddenChildStopsAtAnIndependentOverlay() throws {
      app.launchArguments = ["--agent-device-cover-lab"]
      app.launch()
      defer {
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      let (chain, pastCover, targetFrame) = try measuredCoverLabReading(
        identifier: "cover-lab-overlay-target"
      )
      let hit = try XCTUnwrap(chain.first)
      // The overlay holds the target frame, and the named cover ends the search: the chain keeps
      // exactly that one element and no parent run is read past it.
      XCTAssertTrue(
        hit.rect.cgRect.contains(targetFrame),
        "the overlay must hold the target frame: \(hit.rect)"
      )
      XCTAssertEqual(hit.identifier ?? "", "cover-lab-overlay")
      XCTAssertEqual(chain.count, 1, "the named cover ends the walk: \(chain)")
      XCTAssertTrue(
        (pastCover ?? []).isEmpty,
        "a named cover reads no parent run: \(pastCover ?? [])"
      )
    }
  }
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
  extension RunnerTests {
    /// #5744: the walk's name test trims like the classifier's normalizedText: a whitespace-only
    /// attribute is no name and does not end the search past a cover.
    func testHasNormalizedTextTrimsWhitespaceTheWayTheClassifierDoes() {
      XCTAssertTrue(RunnerAXSnapshotBridge.hasNormalizedText("terms"))
      XCTAssertTrue(RunnerAXSnapshotBridge.hasNormalizedText(" terms "))
      XCTAssertTrue(RunnerAXSnapshotBridge.hasNormalizedText("\n\tterms \r"))
      XCTAssertFalse(RunnerAXSnapshotBridge.hasNormalizedText("   "))
      XCTAssertFalse(RunnerAXSnapshotBridge.hasNormalizedText("\n\t"))
      XCTAssertFalse(RunnerAXSnapshotBridge.hasNormalizedText(nil))
      XCTAssertFalse(RunnerAXSnapshotBridge.hasNormalizedText(NSNull()))
    }
  }
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
  extension RunnerTests {
    private static let remoteSheetViewport = SnapshotViewport.reported(
      box: CGRect(x: 0, y: 0, width: 428, height: 926),
      interfaceOrientation: RunnerInterfaceOrientation.portrait
    )

    /// The hit test takes a portrait-native point; the frames it answers with are in the app's space.
    func testScreenGeometryTurnsThePointAndTheBoxWithTheApp() {
      let proofFrame = CGRect(x: 0, y: 0, width: 402, height: 874)
      let turned = CGRect(x: 0, y: 0, width: 874, height: 402)
      let cases: [(String, Int, CGPoint, CGPoint, CGRect)] = [
        ("unknown", 0, CGPoint(x: 100, y: 300), CGPoint(x: 100, y: 300), proofFrame),
        ("portrait", RunnerInterfaceOrientation.portrait, CGPoint(x: 100, y: 300), CGPoint(x: 100, y: 300), proofFrame),
        (
          "upside down", RunnerInterfaceOrientation.portraitUpsideDown,
          CGPoint(x: 100, y: 300), CGPoint(x: 302, y: 574), proofFrame
        ),
        (
          "landscape left", RunnerInterfaceOrientation.landscapeLeft,
          CGPoint(x: 399, y: 244), CGPoint(x: 244, y: 475), turned
        ),
        (
          "landscape right", RunnerInterfaceOrientation.landscapeRight,
          CGPoint(x: 399, y: 244), CGPoint(x: 158, y: 399), turned
        ),
      ]
      for (name, orientation, point, native, box) in cases {
        let geometry = Self.screenGeometry(portraitSize: proofFrame.size, interfaceOrientation: orientation)
        XCTAssertEqual(geometry.digitizerPoint(from: SurfacePoint(point)).point, native, name)
        XCTAssertEqual(geometry.digitizerBasis.rect, box, name)
      }
    }

    private static let remoteSheetOptionsTarget = CGRect(x: 120.67, y: 468.5, width: 94.33, height: 36)

    private static func touchReceiverEntry(
      automationType: XCUIElement.ElementType,
      x: Double,
      y: Double,
      width: Double,
      height: Double,
      identifier: String? = nil,
      label: String? = nil,
      isRemote: Bool = false,
      virtualContainer: [String: Any]? = nil
    ) -> [String: Any] {
      var entry: [String: Any] = [
        "automationType": NSNumber(value: automationType.rawValue),
        "rect": ["x": x, "y": y, "width": width, "height": height],
      ]
      if let identifier { entry["identifier"] = identifier }
      if let label { entry["label"] = label }
      if isRemote { entry["isRemote"] = true }
      if let virtualContainer { entry["virtualContainer"] = virtualContainer }
      return entry
    }

    private static func normalizedRemoteSheetChain(
      _ leading: [[String: Any]],
      targetFrame: CGRect = remoteSheetOptionsTarget
    ) -> [TouchReceiverElementPayload]? {
      let ancestors: [[String: Any]] = [
        touchReceiverEntry(automationType: .navigationBar, x: 0, y: 0, width: 410, height: 130, identifier: "Example Domain", isRemote: true),
        touchReceiverEntry(automationType: .other, x: 0, y: 0, width: 410, height: 526.33, isRemote: true),
        touchReceiverEntry(automationType: .other, x: 9, y: 390.67, width: 410, height: 526.33, identifier: "ShareSheet.RemoteContainerView"),
      ]
      return normalizedTouchReceiverReading(
        leading + ancestors,
        targetFrame: targetFrame,
        viewport: remoteSheetViewport
      )?.chain
    }

    /// A target's own child inside a remote sheet reports local coordinates in the raw hit test;
    /// normalizing through `SnapshotGeometrySpace.normalized` aligns both to the target rect and
    /// stops at the first normalized ancestor larger than the target.
    func testTouchReceiverChainTranslatesChildOfTargetInRemoteSheet() throws {
      let normalized = try XCTUnwrap(
        Self.normalizedRemoteSheetChain([
          Self.touchReceiverEntry(automationType: .staticText, x: 123.67, y: 85.5, width: 70.33, height: 20.33, label: "Options", isRemote: true),
          Self.touchReceiverEntry(automationType: .button, x: 111.67, y: 77.83, width: 94.33, height: 36, label: "Options", isRemote: true),
        ])
      )
      XCTAssertEqual(normalized.count, 3)
      XCTAssertEqual(normalized[0].label, "Options")
      XCTAssertEqual(normalized[0].rect.x, 132.67, accuracy: 0.01)
      XCTAssertEqual(normalized[0].rect.y, 476.17, accuracy: 0.01)
      XCTAssertEqual(normalized[1].label, "Options")
      XCTAssertEqual(normalized[1].rect.x, 120.67, accuracy: 0.01)
      XCTAssertEqual(normalized[1].rect.y, 468.5, accuracy: 0.01)
      XCTAssertEqual(normalized.map(\.type), ["StaticText", "Button", "NavigationBar"])
      XCTAssertEqual(normalized.map(\.isElement), [nil, nil, nil], "an unreported element is not a proven container")
      XCTAssertEqual(normalized[2].identifier, "Example Domain")
      XCTAssertEqual(normalized[2].rect, SnapshotRect(x: 9, y: 390.67, width: 410, height: 130))
    }

    /// A separate element covering a target inside a translated sheet keeps its distinct identity
    /// and translated screen frame so admission still classifies the touch as covered.
    func testTouchReceiverChainPreservesCoveringElementInTranslatedSheet() throws {
      let normalized = try XCTUnwrap(
        Self.normalizedRemoteSheetChain([
          Self.touchReceiverEntry(automationType: .other, x: 110, y: 70, width: 120, height: 48, identifier: "toast-cover", label: "Copied", isRemote: true),
        ])
      )
      XCTAssertEqual(normalized.count, 1)
      XCTAssertEqual(normalized[0].identifier, "toast-cover")
      XCTAssertEqual(normalized[0].label, "Copied")
      XCTAssertEqual(normalized[0].rect, SnapshotRect(x: 119, y: 460.67, width: 120, height: 48))
    }

    /// Remote web content under a `WebView` ancestor (identified via `automationType`, matching
    /// the snapshot's published type table) stays in screen coordinates instead of shifting twice.
    func testTouchReceiverChainDoesNotTranslateUnderWebViewAncestor() throws {
      let viewport = SnapshotViewport.reported(
        box: CGRect(x: 0, y: 0, width: 402, height: 874),
        interfaceOrientation: RunnerInterfaceOrientation.portrait
      )
      let targetFrame = CGRect(x: 20, y: 640, width: 120, height: 24)
      let chain: [[String: Any]] = [
        Self.touchReceiverEntry(automationType: .link, x: 20, y: 640, width: 120, height: 24, label: "Learn more", isRemote: true),
        Self.touchReceiverEntry(automationType: .other, x: 0, y: 0, width: 402, height: 317, isRemote: true),
        Self.touchReceiverEntry(automationType: .webView, x: 0, y: 557.67, width: 402, height: 316.33),
        Self.touchReceiverEntry(automationType: .window, x: 0, y: 0, width: 402, height: 874),
      ]
      let normalized = try XCTUnwrap(
        Self.normalizedTouchReceiverReading(chain, targetFrame: targetFrame, viewport: viewport)?.chain
      )
      XCTAssertEqual(normalized[0].label, "Learn more")
      XCTAssertEqual(normalized[0].rect, SnapshotRect(x: 20, y: 640, width: 120, height: 24))
    }

    /// When a full-screen in-process bridge separates the remote root from its host container,
    /// keeping the full ancestor chain translates the field to the host's screen position.
    func testTouchReceiverChainTranslatesAcrossFullScreenBridgeToHost() throws {
      let viewport = SnapshotViewport.reported(
        box: CGRect(x: 0, y: 0, width: 430, height: 932),
        interfaceOrientation: RunnerInterfaceOrientation.portrait
      )
      let targetFrame = CGRect(x: 16, y: 840, width: 398, height: 44)
      let chain: [[String: Any]] = [
        Self.touchReceiverEntry(automationType: .searchField, x: 16, y: 705, width: 398, height: 44, label: "Search", isRemote: true),
        Self.touchReceiverEntry(automationType: .other, x: 0, y: 0, width: 430, height: 797, isRemote: true),
        Self.touchReceiverEntry(automationType: .other, x: 0, y: 0, width: 430, height: 932),
        Self.touchReceiverEntry(automationType: .other, x: 0, y: 135, width: 430, height: 797, identifier: "Sheet.Host"),
        Self.touchReceiverEntry(automationType: .window, x: 0, y: 0, width: 430, height: 932),
      ]
      let normalized = try XCTUnwrap(
        Self.normalizedTouchReceiverReading(chain, targetFrame: targetFrame, viewport: viewport)?.chain
      )
      XCTAssertEqual(normalized[0].label, "Search")
      XCTAssertEqual(normalized[0].rect, SnapshotRect(x: 16, y: 840, width: 398, height: 44))
    }

    /// A Metal canvas `virtualContainer` inside a remote sheet shifts by the same delta and is
    /// kept only when the translated container holds `targetFrame`.
    func testTouchReceiverChainShiftsVirtualContainerInRemoteSheet() throws {
      let targetFrame = CGRect(x: 20, y: 420, width: 100, height: 100)
      let chain: [[String: Any]] = [
        Self.touchReceiverEntry(
          automationType: .other,
          x: 0,
          y: 0,
          width: 410,
          height: 500,
          isRemote: true,
          virtualContainer: [
            "identifier": "photos_layout",
            "rect": ["x": 0, "y": 0, "width": 410, "height": 500],
          ]
        ),
        Self.touchReceiverEntry(automationType: .other, x: 9, y: 390, width: 410, height: 500, identifier: "PHPicker.Host"),
      ]

      let normalized = try XCTUnwrap(
        Self.normalizedTouchReceiverReading(chain, targetFrame: targetFrame, viewport: Self.remoteSheetViewport)?.chain
      )
      XCTAssertEqual(
        normalized[0].virtualContainer,
        TouchReceiverVirtualContainerPayload(
          identifier: "photos_layout",
          rect: SnapshotRect(x: 9, y: 390, width: 410, height: 500)
        )
      )
      let outsideTarget = CGRect(x: 20, y: 120, width: 100, height: 100)
      let dropped = try XCTUnwrap(
        Self.normalizedTouchReceiverReading(chain, targetFrame: outsideTarget, viewport: Self.remoteSheetViewport)?.chain
      )
      XCTAssertNil(dropped[0].virtualContainer)
    }
  }
#endif
