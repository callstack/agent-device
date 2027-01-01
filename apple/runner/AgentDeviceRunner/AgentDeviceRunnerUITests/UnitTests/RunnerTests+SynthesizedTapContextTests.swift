import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
import ObjectiveC.runtime

extension RunnerTests {
  /// Whether this device takes the coordinate tap's deferred route: an iPhone with one screen.
  private var tapDefersTheWindowQuery: Bool {
    UIDevice.current.userInterfaceIdiom == .phone && XCUIScreen.screens.count == 1
  }

  /// Runs `body` while counting every XCTest element query that lists its matches.
  func countingElementQueries<T>(_ body: () throws -> T) throws -> (result: T, queries: Int) {
    let selector = #selector(getter: XCUIElementQuery.allElementsBoundByIndex)
    let query = try XCTUnwrap(class_getInstanceMethod(XCUIElementQuery.self, selector))
    let originalQuery = method_getImplementation(query)
    var queries = 0
    let countedQuery = imp_implementationWithBlock({ (target: AnyObject) -> NSArray in
      queries += 1
      typealias Query = @convention(c) (AnyObject, Selector) -> NSArray
      return unsafeBitCast(originalQuery, to: Query.self)(target, selector)
    } as @convention(block) (AnyObject) -> NSArray)
    method_setImplementation(query, countedQuery)
    defer {
      method_setImplementation(query, originalQuery)
      imp_removeBlock(countedQuery)
    }
    let result = try body()
    return (result, queries)
  }

  /// An iPhone coordinate tap books the screen, in the app's orientation, as its window without
  /// a windows query, and that screen is the frame the windows query names.
  @MainActor
  func testCoordinateTapOnASoleScreenPhoneBooksTheScreenWithoutAWindowsQuery() throws {
    guard tapDefersTheWindowQuery else { return }
    app.launch()
    mainOwned.app = app
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let windowContext = try XCTUnwrap(try synthesizedCoordinateContext(app: app))
    XCTAssertNotNil(windowContext.resolvedWindow, "the fixture tree must name its window")

    let (booked, queries) = try countingElementQueries { deferredWindowContext(app: app) }
    let tapContext = try XCTUnwrap(booked)

    XCTAssertEqual(queries, 0, "the tap's context runs no windows query")
    guard case .deferred = tapContext.windowSource else {
      return XCTFail("the tap defers its windows query: \(tapContext.windowSource)")
    }
    XCTAssertNil(tapContext.dispatchWindow)
    XCTAssertFalse(tapContext.treeUnreadable, "nothing proved the tree unreadable")
    XCTAssertEqual(tapContext.accessibilityHealth, windowContext.accessibilityHealth)
    XCTAssertEqual(tapContext.geometry.windowOnScreen.rect, windowContext.geometry.windowOnScreen.rect)
    XCTAssertEqual(tapContext.geometry.orientation, windowContext.geometry.orientation)
  }

  /// A resolved window that fills an iPhone's only screen routes its records to that screen, so
  /// dispatch does not re-read the window; the window stays on the context for its other reads.
  @MainActor
  func testAWindowFillingASoleScreenPhoneRoutesRecordsToTheScreen() throws {
    guard tapDefersTheWindowQuery else { return }
    app.launch()
    mainOwned.app = app
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let context = try XCTUnwrap(try synthesizedCoordinateContext(app: app))
    guard case .resolved(_, fillsSoleScreen: true) = context.windowSource else {
      return XCTFail("the fixture window fills the screen: \(context.windowSource)")
    }
    XCTAssertNotNil(context.resolvedWindow)
    XCTAssertNil(context.dispatchWindow)
    XCTAssertEqual(soleScreenGeometry(app: app, phoneOnly: true)?.windowOnScreen.rect, context.geometry.windowOnScreen.rect)
  }

  /// The coordinate tap command itself, with the daemon's evidence that no text input is under the
  /// point, taps through the deferred route: the tap lands, and no windows query runs from
  /// preparation to response.
  @MainActor
  func testCoordinateTapCommandOnASoleScreenPhoneLandsWithoutAWindowsQuery() throws {
    guard tapDefersTheWindowQuery else { return }
    let queries = try pressWitness { x, y in
      #"{"appBundleId":"com.callstack.agentdevice.runner","command":"tap","commandId":"tap-deferred-window","x":\#(x),"y":\#(y),"synthesized":true,"coordinateTapTextInputEvidence":{"targetBundleId":"com.callstack.agentdevice.runner","point":{"x":\#(x),"y":\#(y)},"textInputRects":[]}}"#
    }
    XCTAssertEqual(queries, 0)
  }

  /// The long press command takes the same deferred route in portrait. A 60 ms hold presses the button.
  @MainActor
  func testLongPressCommandOnASoleScreenPhoneLandsWithoutAWindowsQuery() throws {
    guard tapDefersTheWindowQuery else { return }
    XCTAssertEqual(try pressWitness(witnessLongPress), 0)
  }

  /// #5804: in landscape the long press reads its window, so a display reported smaller than the app
  /// does not become the rotation basis and the press still lands.
  @MainActor
  func testLandscapeLongPressCommandLandsWhenTheReportedDisplayIsUndersized() throws {
    guard tapDefersTheWindowQuery else { return }
    XCUIDevice.shared.orientation = .landscapeLeft
    defer { XCUIDevice.shared.orientation = .portrait }
    let restoreDisplay = try reportUndersizedSoleDisplay()
    defer { restoreDisplay() }
    _ = try pressWitness { x, y in
      let window = try onScreenWindowFrame(app: app)
      XCTAssertGreaterThan(window.width, window.height)
      return witnessLongPress(x, y)
    }
  }

  private func witnessLongPress(_ x: CGFloat, _ y: CGFloat) -> String {
    #"{"appBundleId":"com.callstack.agentdevice.runner","command":"longPress","commandId":"long-press-witness","x":\#(x),"y":\#(y),"durationMs":60}"#
  }

  /// Runs the command `json` builds for the witness button's center, asserts that it presses the
  /// button once, and returns how many element queries it ran.
  @MainActor
  private func pressWitness(_ json: (CGFloat, CGFloat) throws -> String) throws -> Int {
    app.launchArguments = ["--agent-device-text-entry-regression", "--agent-device-text-entry-tap-witness"]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.launchArguments = []
      app.terminate()
    }
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    clearSnapshotXCTestChannelPenalty(reason: "fresh-runner")
    let button = app.buttons["agent-device-tap-witness"]
    XCTAssertTrue(button.waitForFixtureExistence(timeout: appExistenceTimeout))
    let frame = button.frame
    let command = try runnerCommandFixture(json(frame.midX, frame.midY))
    let (response, queries) = try countingElementQueries {
      try executeOnMainPrepared(command: command, activeApp: app, activeAppBundleId: "com.callstack.agentdevice.runner")
    }
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(app.staticTexts["agent-device-tap-witness-presses"].label, "presses=1")
    return queries
  }
}
#endif
