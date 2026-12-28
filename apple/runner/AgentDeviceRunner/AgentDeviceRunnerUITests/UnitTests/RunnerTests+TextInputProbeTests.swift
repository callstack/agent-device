import XCTest

extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
  /// A recorded box prunes the candidates a point's lookup resolves, so it may refuse only a box that
  /// cannot hold the point, in the space `contentTranslation` names: refusing the input the tap lies on
  /// would make the runner answer that a fillable point holds no text input.
  @MainActor
  func testTextInputBoxRefusesOnlyBoxesThatMissThePoint() {
    let point = CGPoint(x: 50, y: 40)
    let reachesPoint = CGRect(x: 10, y: 20, width: 100, height: 40)
    let missesPoint = CGRect(x: 10, y: 200, width: 100, height: 40)
    let movedOntoPoint = CGRect(x: 10, y: -60, width: 100, height: 40)
    let vector = CGSize(width: 0, height: 80)
    func holds(_ box: CGRect?, _ translation: TextEntryContentTranslation) -> Bool {
      Self.textInputBox(box, holds: point, contentTranslation: translation)
    }

    XCTAssertTrue(holds(reachesPoint, .none))
    XCTAssertFalse(holds(missesPoint, .none), "a screen box that misses the point is no candidate")
    XCTAssertTrue(
      holds(movedOntoPoint, .known(vector)),
      "a content box the window's vector moves onto the point is a candidate"
    )
    XCTAssertFalse(holds(missesPoint, .known(vector)), "no vector places that box on the point")
    XCTAssertTrue(holds(reachesPoint, .known(vector)), "a live screen box is held whatever the vector says")
    XCTAssertTrue(holds(missesPoint, .unknown), "an unreadable vector refuses nothing")
    XCTAssertTrue(holds(nil, .none), "an unrecorded box refuses nothing")
  }

#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
  /// One text-input lookup walks the lit windows once, however many input types it queries.
  @MainActor
  func testTextInputProbeWalksTheLitWindowsOnce() throws {
    try withLitPanelWindow(frame: CGRect(x: 0, y: 0, width: 669, height: 951)) { windowListReads in
      setRequestLitPanel(from: try runnerCommandFixture(
        #"{"command":"type","litPanel":{"displayId":3,"widthPt":669,"heightPt":951}}"#
      ))
      _ = try probeTextInputs(app: app, point: CGPoint(x: 10, y: 10), contentTranslation: .none)
      XCTAssertEqual(windowListReads(), 1)
    }
  }

  /// A content-vector read on a lit-panel request that nothing booked yet books the request's
  /// window and answers its origin, instead of refusing for want of an earlier booking.
  @MainActor
  func testUnbookedLitPanelContentTranslationBooksTheRequestWindow() throws {
    try withLitPanelWindow(frame: CGRect(x: 0, y: 80, width: 669, height: 871)) { _ in
      setRequestLitPanel(from: try runnerCommandFixture(#"{"command":"type","litPanel":{"displayId":3,"widthPt":669,"heightPt":951}}"#))
      guard case .known(let vector) = liveContentTranslation(app: app) else { return XCTFail("no vector") }
      XCTAssertEqual(vector, CGSize(width: 0, height: 80))
      XCTAssertNotNil(litPanelState.surface)
    }
  }

  func testTextInputProbePreservesEnclosingRunnerWait() {
    app.launchArguments = ["--agent-device-text-entry-regression"]
    app.launch()
    defer {
      textInputProbeIssueForTesting = nil
      app.terminate()
    }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let point = CGPoint(x: field.frame.midX, y: field.frame.midY)
    let completed = expectation(description: "optional probe completed inside runner wait")
    DispatchQueue.main.async {
      self.textInputProbeIssueForTesting = XCTIssue(type: .assertionFailure, compactDescription: "Optional probe issue during runner wait")
      _ = try? self.probeTextInputs(app: self.app, point: point, contentTranslation: .none)
      completed.fulfill()
    }
    guard XCTWaiter.wait(for: [completed], timeout: 5) == .completed else {
      return XCTFail("Optional probe interrupted the runner wait")
    }
    XCTAssertNil(textInputProbeIssues)
    NSLog("AGENT_DEVICE_RUNNER_OPTIONAL_PROBE_WAIT_COMPLETED")
  }

  func testTextInputProbeIssueScopeIsThreadBound() {
    let issue = XCTIssue(type: .assertionFailure, compactDescription: "Issue scope thread check")
    XCTAssertFalse(containTextInputProbeIssue(issue))
    let scope = TextInputProbeIssues()
    suppressedIssueLock.lock()
    textInputProbeIssues = scope
    suppressedIssueLock.unlock()
    defer {
      suppressedIssueLock.lock()
      textInputProbeIssues = nil
      suppressedIssueLock.unlock()
    }
    let finished = DispatchSemaphore(value: 0)
    let result = ProbeThreadResult()
    Thread.detachNewThread {
      result.contained = self.containTextInputProbeIssue(issue)
      finished.signal()
    }
    guard finished.wait(timeout: .now() + 2) == .success else {
      return XCTFail("Background issue classification did not finish")
    }
    XCTAssertFalse(result.contained)
    XCTAssertEqual(scope.count, 0)
    XCTAssertTrue(containTextInputProbeIssue(issue))
    XCTAssertEqual(scope.count, 1)
  }

  /// Simulator HID returns at finger-up, which can precede the button's action.
  @MainActor
  private func assertSingleTapWitnessPress(file: StaticString = #filePath, line: UInt = #line) {
    let count = app.staticTexts["agent-device-tap-witness-presses"]
    let changed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label != %@", "presses=0"), object: count)
    XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: appExistenceTimeout), .completed, file: file, line: line)
    XCTAssertEqual(count.label, "presses=1", file: file, line: line)
  }

#if targetEnvironment(simulator)
  @MainActor
  func testPhoneCoordinateTapListsOnlyInputTypesAtThePoint() throws {
    try XCTSkipUnless(
      UIDevice.current.userInterfaceIdiom == .phone && XCUIScreen.screens.count == 1,
      "Requires a single-screen iPhone"
    )
    app.launchArguments = [
      "--agent-device-text-entry-regression", "--agent-device-text-entry-tap-witness",
      "--agent-device-insert-text-view-on-focus",
    ]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    clearSnapshotXCTestChannelPenalty(reason: "fresh-runner")

    func tap(_ element: XCUIElement) throws -> Int {
      let frame = element.frame
      let command = try runnerCommandFixture(
        #"{"command":"tap","x":\#(frame.midX),"y":\#(frame.midY),"synthesized":true}"#
      )
      let (response, queries) = try countingElementQueries {
        try executeOnMainPrepared(command: command, activeApp: app)
      }
      XCTAssertTrue(response.ok, String(describing: response.error))
      return queries
    }

    let button = app.buttons["agent-device-tap-witness"]
    let frame = button.frame
    let (input, listings) = try countingElementQueries {
      mainOwned.soleDisplayPortraitSize = CGSize(width: 1, height: 1)
      defer { mainOwned.soleDisplayPortraitSize = nil }
      return try coordinateTapTextInputAt(app: app, x: frame.midX, y: frame.midY)
    }
    XCTAssertEqual(listings, 3, "Without a full-screen window the tap must read the live window and the field")
    XCTAssertNil(input)

    XCTAssertEqual(try tap(field), 2, "One combined listing and one listing for the matching type")
    XCTAssertTrue(app.textViews["inserted-text-view"].waitForFixtureExistence(timeout: appExistenceTimeout))
    let witness = try XCTUnwrap(textEntryTapWitness)
    XCTAssertEqual(try witness.element.snapshot().identifier, "agent-device-hardware-keyboard-input")

    XCTAssertEqual(try tap(button), 1, "The combined listing rules out all inputs")
    XCTAssertNil(textEntryTapWitness)
    assertSingleTapWitnessPress()
  }
#endif

  @MainActor
  func testHealthyCoordinateTapPreservesBareTypingWitness() throws {
    app.launchArguments = ["--agent-device-text-entry-regression"]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let frame = field.frame
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    clearSnapshotXCTestChannelPenalty(reason: "fresh-runner")
    let failures = currentXCTestFailureCount()
    let tap = try runnerCommandFixture(
      #"{"appBundleId":"com.callstack.agentdevice.runner","command":"tap","commandId":"tap-healthy-probe","x":\#(frame.midX),"y":\#(frame.midY),"synthesized":true}"#
    )
    let tapped = try execute(command: tap)
    XCTAssertTrue(tapped.ok, String(describing: tapped.error))
    XCTAssertNotNil(textEntryTapWitness)
    XCTAssertFalse(isSnapshotXCTestChannelPenalized(bundleId: mainOwned.bundleId))
    try XCTSkipIf(isKeyboardVisible(app: app), "software keyboard is up; hidden-keyboard witness cannot be exercised")
    let type = try runnerCommandFixture(#"{"appBundleId":"com.callstack.agentdevice.runner","command":"type","commandId":"type-healthy-probe","text":"probe-witness","textEntryMode":"append"}"#)
    let typed = try execute(command: type)
    XCTAssertTrue(typed.ok, String(describing: typed.error))
    XCTAssertEqual(typed.data?.textEntryRoute, "xctest-element")
    XCTAssertNil(textEntryTapWitness, "the type must consume the tap witness it was addressed by")
    XCTAssertEqual(field.value as? String, "probe-witness")
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
  }

  @MainActor
  func testFreshCoordinateTapEvidenceSkipsProbeAndClearsTypingWitness() throws {
    app.launchArguments = ["--agent-device-text-entry-regression", "--agent-device-text-entry-tap-witness"]
    app.launch()
    defer {
      textInputProbeIssueForTesting = nil
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    clearSnapshotXCTestChannelPenalty(reason: "fresh-runner")
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let fieldFrame = field.frame
    let fieldTap = try runnerCommandFixture(
      #"{"appBundleId":"com.callstack.agentdevice.runner","command":"tap","commandId":"tap-field-before-exclusion","x":\#(fieldFrame.midX),"y":\#(fieldFrame.midY),"synthesized":true}"#
    )
    XCTAssertTrue(try execute(command: fieldTap).ok)
    XCTAssertNotNil(textEntryTapWitness)
    let button = app.buttons["agent-device-tap-witness"]
    let frame = button.frame
    textInputProbeIssueForTesting = XCTIssue(type: .assertionFailure, compactDescription: "excluded point must not query text inputs")
    let tap = try runnerCommandFixture(
      #"{"appBundleId":"com.callstack.agentdevice.runner","command":"tap","commandId":"tap-excluded-point","x":\#(frame.midX),"y":\#(frame.midY),"synthesized":true,"coordinateTapTextInputEvidence":{"targetBundleId":"com.callstack.agentdevice.runner","point":{"x":\#(frame.midX),"y":\#(frame.midY)},"textInputRects":[{"x":\#(fieldFrame.minX),"y":\#(fieldFrame.minY),"width":\#(fieldFrame.width),"height":\#(fieldFrame.height)}]}}"#
    )
    let response = try execute(command: tap)
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertNotNil(textInputProbeIssueForTesting, "skipping must bypass all optional text-input queries")
    textInputProbeIssueForTesting = nil
    XCTAssertNil(textEntryTapWitness, "a skipped probe must clear the preceding field's typing authorization")
    assertSingleTapWitnessPress()
    try XCTSkipIf(isKeyboardVisible(app: app), "software keyboard is up; hidden-keyboard authorization cannot be exercised")
    let type = try runnerCommandFixture(#"{"appBundleId":"com.callstack.agentdevice.runner","command":"type","commandId":"type-after-exclusion","text":"must-not-type","textEntryMode":"append"}"#)
    let typed = try execute(command: type)
    XCTAssertFalse(typed.ok)
    XCTAssertEqual(typed.error?.code, "TEXT_INPUT_NOT_FOCUSED")
    XCTAssertEqual(field.value as? String, "")
  }

  @MainActor
  func testCoordinateTapChecksXCTestChannelPenaltyForActiveTargetBundle() throws {
    let surfaceBundleId = "com.apple.SafariViewService"
    app.launchArguments = ["--agent-device-text-entry-regression", "--agent-device-text-entry-tap-witness"]
    app.launch()
    defer {
      textInputProbeIssueForTesting = nil
      clearSnapshotXCTestChannelPenalty(reason: "test-cleanup")
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.launchArguments = []
      app.terminate()
    }
    let button = app.buttons["agent-device-tap-witness"]
    XCTAssertTrue(button.waitForFixtureExistence(timeout: appExistenceTimeout))
    let frame = button.frame
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    clearSnapshotXCTestChannelPenalty(reason: "fresh-runner")
    penalizeSnapshotXCTestChannel(bundleId: surfaceBundleId, reason: "test-active-target-penalty")
    XCTAssertFalse(isSnapshotXCTestChannelPenalized(bundleId: mainOwned.bundleId))
    XCTAssertTrue(isSnapshotXCTestChannelPenalized(bundleId: surfaceBundleId))

    textInputProbeIssueForTesting = XCTIssue(
      type: .assertionFailure,
      compactDescription: "penalized active target must not query text inputs"
    )
    let tap = try runnerCommandFixture(
      #"{"appBundleId":"com.callstack.agentdevice.runner","command":"tap","commandId":"tap-penalized-surface","x":\#(frame.midX),"y":\#(frame.midY),"synthesized":true}"#
    )
    let response = try executeOnMainPrepared(
      command: tap,
      activeApp: app,
      activeAppBundleId: surfaceBundleId
    )
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertNotNil(textInputProbeIssueForTesting, "penalty on activeAppBundleId must skip optional text-input probing")
    textInputProbeIssueForTesting = nil
    assertSingleTapWitnessPress()
  }

  @MainActor
  func testCoordinateTapEvidenceContainingInputPreservesBareTypingWitness() throws {
    app.launchArguments = ["--agent-device-text-entry-regression"]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let frame = field.frame
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    clearSnapshotXCTestChannelPenalty(reason: "fresh-runner")
    let tap = try runnerCommandFixture(
      #"{"appBundleId":"com.callstack.agentdevice.runner","command":"tap","commandId":"tap-input-evidence","x":\#(frame.midX),"y":\#(frame.midY),"synthesized":true,"coordinateTapTextInputEvidence":{"targetBundleId":"com.callstack.agentdevice.runner","point":{"x":\#(frame.midX),"y":\#(frame.midY)},"textInputRects":[{"x":\#(frame.minX),"y":\#(frame.minY),"width":\#(frame.width),"height":\#(frame.height)}]}}"#
    )
    XCTAssertTrue(try execute(command: tap).ok)
    XCTAssertNotNil(textEntryTapWitness)
    try XCTSkipIf(isKeyboardVisible(app: app), "software keyboard is up; hidden-keyboard witness cannot be exercised")
    let type = try runnerCommandFixture(#"{"appBundleId":"com.callstack.agentdevice.runner","command":"type","commandId":"type-input-evidence","text":"evidence-witness","textEntryMode":"append"}"#)
    let response = try execute(command: type)
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(response.data?.textEntryRoute, "xctest-element")
    XCTAssertEqual(field.value as? String, "evidence-witness")
  }

  func testTextInputProbeContainmentExcludesRequiredReadsAndLaterIssues() {
    app.launchArguments = ["--agent-device-text-entry-regression"]
    app.launch()
    defer {
      textInputProbeIssueForTesting = nil
      app.terminate()
    }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let point = CGPoint(x: field.frame.midX, y: field.frame.midY)
    let expected = XCTIssue(type: .assertionFailure, compactDescription: "Required query failure must escape optional containment")
    let options = XCTExpectedFailure.Options()
    var observed = 0
    options.issueMatcher = { issue in
      guard issue.type == expected.type, issue.compactDescription == expected.compactDescription else { return false }
      observed += 1
      return true
    }
    XCTExpectFailure("Required read and later issue belong to their caller", options: options) {
      textInputProbeIssueForTesting = expected
      _ = try? textInputCandidatesAt(app: app, point: point, contentTranslation: .none)
      _ = try? probeTextInputs(app: app, point: point, contentTranslation: .none)
      record(expected)
    }
    XCTAssertEqual(observed, 2)
  }

  @MainActor
  func testSuppressedAxIssueMakesTextInputProbeUnavailable() throws {
    app.launchArguments = ["--agent-device-text-entry-regression"]
    app.launch()
    defer {
      textInputProbeIssueForTesting = nil
      app.terminate()
    }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let frame = field.frame
    let issue = XCTIssue(type: .assertionFailure, compactDescription: "Failed to get matching snapshot: kAXErrorIllegalArgument")
    textInputProbeIssueForTesting = issue
    let outcome = try probeTextInputs(app: app, point: CGPoint(x: frame.midX, y: frame.midY), contentTranslation: .none)
    guard case .unavailable = outcome else {
      return XCTFail("A suppressed AX issue must discard the matching candidate")
    }
    textInputProbeIssueForTesting = issue
    XCTAssertNil(try coordinateTapTextInputAt(app: app, x: frame.midX, y: frame.midY))
    XCTAssertNil(textInputProbeIssueForTesting, "The tap must exercise the failing lookup")
  }

  @MainActor
  func testFreshCoordinateTapContainsUnavailableTextInputProbe() throws {
    app.launchArguments = ["--agent-device-text-entry-regression"]
    app.launch()
    defer {
      textInputProbeIssueForTesting = nil
      clearSnapshotXCTestChannelPenalty(reason: "test-cleanup")
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let target = app.staticTexts["Agent Device Runner"]
    XCTAssertTrue(target.waitForFixtureExistence(timeout: appExistenceTimeout))
    let frame = target.frame
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    clearSnapshotXCTestChannelPenalty(reason: "fresh-runner")
    let failures = currentXCTestFailureCount()
    textInputProbeIssueForTesting = XCTIssue(type: .assertionFailure, compactDescription: "Injected optional text input query failure")
    let command = try runnerCommandFixture(
      #"{"appBundleId":"com.callstack.agentdevice.runner","command":"tap","commandId":"tap-probe-unavailable","x":\#(frame.midX),"y":\#(frame.midY),"synthesized":true}"#
    )
    let response = try execute(command: command)
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
    XCTAssertFalse(isSnapshotXCTestChannelPenalized(bundleId: mainOwned.bundleId))
    XCTAssertNil(textEntryTapWitness)
    let type = try runnerCommandFixture(#"{"appBundleId":"com.callstack.agentdevice.runner","command":"type","commandId":"type-after-unavailable-probe","text":"must-not-type","textEntryMode":"append"}"#)
    let typed = try execute(command: type)
    XCTAssertFalse(typed.ok)
    XCTAssertEqual(typed.error?.code, "TEXT_INPUT_NOT_FOCUSED")
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    let fieldFrame = field.frame
    let nextTap = try runnerCommandFixture(
      #"{"appBundleId":"com.callstack.agentdevice.runner","command":"tap","commandId":"tap-after-probe-recovery","x":\#(fieldFrame.midX),"y":\#(fieldFrame.midY),"synthesized":true}"#
    )
    XCTAssertTrue(try execute(command: nextTap).ok)
    XCTAssertNotNil(textEntryTapWitness)
    let retype = try runnerCommandFixture(#"{"appBundleId":"com.callstack.agentdevice.runner","command":"type","commandId":"type-after-probe-recovery","text":"must-not-type","textEntryMode":"append"}"#)
    let retyped = try execute(command: retype)
    XCTAssertTrue(retyped.ok, String(describing: retyped.error))
    XCTAssertEqual(field.value as? String, "must-not-type")
  }

  /// The dense chat screen: a scroll of selectable text rows over the one editable field and one
  /// control that is no input. Both of this screen's tests start here, and each terminates the app
  /// when it finishes.
  @MainActor
  func launchDenseTextInputScreen() -> (field: XCUIElement, control: XCUIElement) {
    app.launchArguments = ["--agent-device-text-entry-regression", "--agent-device-text-entry-dense-text-views"]
    app.launch()
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let control = app.buttons["agent-device-dense-text-entry-press"]
    XCTAssertTrue(control.waitForFixtureExistence(timeout: appExistenceTimeout))
    return (field, control)
  }

  /// A chat screen whose selectable `Text` rows are text views: the lookup must not resolve one input
  /// per row, because each resolution is its own round trip and the command's deadline cannot cover
  /// them all (#5429). Resolutions are counted at the read each one makes.
  @MainActor
  func testTextInputProbeResolvesFewerInputsThanTheScreensTextViews() throws {
    let (field, button) = launchDenseTextInputScreen()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let rowCount = app.textViews.count
    XCTAssertGreaterThanOrEqual(rowCount, 40, "the fixture must stand in for a chat screen of many text views")

    let snapshotSelector = NSSelectorFromString("snapshotWithError:")
    let snapshotMethod = try XCTUnwrap(class_getInstanceMethod(XCUIElement.self, snapshotSelector))
    let originalSnapshot = method_getImplementation(snapshotMethod)
    var resolutions = 0
    let counted = imp_implementationWithBlock({ (target: AnyObject, error: UnsafeMutablePointer<NSError?>?) -> AnyObject? in
      resolutions += 1
      typealias Read = @convention(c) (AnyObject, Selector, UnsafeMutablePointer<NSError?>?) -> AnyObject?
      return unsafeBitCast(originalSnapshot, to: Read.self)(target, snapshotSelector, error)
    } as @convention(block) (AnyObject, UnsafeMutablePointer<NSError?>?) -> AnyObject?)
    method_setImplementation(snapshotMethod, counted)
    defer {
      method_setImplementation(snapshotMethod, originalSnapshot)
      imp_removeBlock(counted)
    }

    let emptyPoint = CGPoint(x: button.frame.midX, y: button.frame.midY)
    let atButton = try probeTextInputs(app: app, point: emptyPoint, contentTranslation: .none)
    let buttonResolutions = resolutions
    resolutions = 0
    let fieldPoint = CGPoint(x: field.frame.midX, y: field.frame.midY)
    let atField = try probeTextInputs(app: app, point: fieldPoint, contentTranslation: .none)
    let fieldResolutions = resolutions

    guard case .absent = atButton else {
      return XCTFail("the point on the screen's only non-input control holds no text input: \(atButton)")
    }
    guard case .matches(let inputs) = atField, let first = inputs.first else {
      return XCTFail("the point on the editable field must still resolve its input: \(atField)")
    }
    XCTAssertEqual(first.identity?.identifier, "agent-device-hardware-keyboard-input")
    XCTAssertLessThan(
      buttonResolutions,
      rowCount,
      "an empty point must not resolve one input per text view: \(buttonResolutions) resolutions for \(rowCount) text views"
    )
    XCTAssertLessThan(
      fieldResolutions,
      rowCount,
      "a fillable point must not resolve one input per text view: \(fieldResolutions) resolutions for \(rowCount) text views"
    )
  }

  /// A coordinate fill still reaches the field of a screen full of text views: the point lookup that
  /// binds its typing must resolve the editable input at that point (#5429).
  @MainActor
  func testCoordinateFillOnADenseTextScreenTypesIntoTheFieldAtItsPoint() throws {
    let (field, _) = launchDenseTextInputScreen()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let frame = field.frame
    let fill = try runnerCommandFixture(
      #"{"command":"type","commandId":"fill-dense-text-screen","text":"dense-witness","textEntryMode":"replace","x":\#(frame.midX),"y":\#(frame.midY)}"#
    )
    let filled = try executeTypeCommand(activeApp: app, command: fill)
    XCTAssertTrue(filled.ok, String(describing: filled.error))
    XCTAssertEqual(field.value as? String, "dense-witness")
  }
#endif
}

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
private final class ProbeThreadResult: @unchecked Sendable {
  var contained = false
}
#endif
