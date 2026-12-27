import OSLog
import XCTest

extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
  @MainActor
  func testConfirmedInputReadinessReturnsBeforeItsReadinessWindow() throws {
    app.launchArguments = ["--agent-device-text-entry-regression"]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    field.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: field))
    let failures = currentXCTestFailureCount()
    let startedAt = Date()
    try waitForTextEntryReadinessAfterTap(app: app, element: field)
    let elapsed = Date().timeIntervalSince(startedAt)
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: field))
    XCTAssertLessThan(elapsed, TextEntryTiming.readinessTimeout)
  }

  /// Each accessibility query snapshots the whole application. A query took about 90 ms on
  /// Bluesky's React Native Search screen (iPhone 17 Pro, iOS 27.0), so a fill's cost there is its
  /// query count. The fixture field counts how often XCTest reads its value, which it does once per
  /// query. Its value is masked, so the count does not depend on how many read-back polls fit in a
  /// stability window. This fill made 17 queries when each read served the reads after it until the
  /// next dispatch, and 35 when every attribute was read from the live element.
  @MainActor
  func testFillReadsEachResolvedFieldThroughOneSnapshot() throws {
    app.launchArguments = [
      "--agent-device-text-entry-regression",
      "--agent-device-text-entry-soft-keyboard",
      "--agent-device-text-entry-counts-value-reads",
    ]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    // With the keyboard already up, the focus step taps and returns without polling for focus, so
    // the count does not depend on how fast the keyboard appears.
    field.tap()
    try XCTSkipUnless(
      app.keyboards.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout),
      "software keyboard is down: this simulator cannot exercise the keyboard-visible fill branch"
    )
    let valueReads = app.staticTexts["agent-device-text-entry-value-reads"]
    let frame = field.frame
    let fill = try runnerCommandFixture(
      #"{"command":"type","commandId":"fill-counted-reads","text":"hello","textEntryMode":"replace","x":\#(frame.midX),"y":\#(frame.midY)}"#
    )

    let readsBefore = try XCTUnwrap(Int(valueReads.label))
    let response = try executeTypeCommand(activeApp: app, command: fill)
    let readsAfter = try XCTUnwrap(Int(valueReads.label))

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(response.data?.textEntryRoute, "xctest-element")
    XCTAssertEqual(valueReads.value as? String, "hello")
    XCTAssertLessThanOrEqual(readsAfter - readsBefore, 24)
  }

  /// An unbound target without a live element resolves through its refresh point's lookup, which
  /// has already snapshotted the input it finds. The resolution reads the app no more often than the
  /// lookup alone does.
  @MainActor
  func testUnboundResolutionReadsItsInputThroughThePointLookup() throws {
    app.launchArguments = ["--agent-device-text-entry-regression", "--agent-device-text-entry-counts-value-reads"]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let valueReads = app.staticTexts["agent-device-text-entry-value-reads"]
    let frame = field.frame
    let point = CGPoint(x: frame.midX, y: frame.midY)
    func countingReads<T>(_ body: () throws -> T) throws -> (T, Int) {
      let before = try XCTUnwrap(Int(valueReads.label))
      let value = try body()
      return (value, try XCTUnwrap(Int(valueReads.label)) - before)
    }
    let target = TextEntryTarget(element: nil, refreshPoint: point, prefersFocusedElement: false, contentTranslation: .none)

    let (lookup, lookupReads) = try countingReads { try textInputCandidatesAt(app: app, point: point, contentTranslation: .none).first }
    let (input, resolutionReads) = try countingReads { try resolveTextEntryInput(app: app, target: target) }

    XCTAssertEqual(lookup?.snapshot?.identifier, "agent-device-hardware-keyboard-input")
    XCTAssertEqual(input?.snapshot?.identifier, "agent-device-hardware-keyboard-input")
    XCTAssertEqual(resolutionReads, lookupReads)
  }

#if targetEnvironment(simulator)
  @MainActor
  func testFillHandleKeepsItsTypeWhenFocusInsertsATextView() throws {
    app.launchArguments = ["--agent-device-text-entry-regression", "--agent-device-insert-text-view-on-focus"]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let point = CGPoint(x: field.frame.midX, y: field.frame.midY)
    textInputListingsForTesting = 0
    let inputs = try textInputCandidatesAt(app: app, point: point, contentTranslation: .none, forFill: true)
    XCTAssertEqual(textInputListingsForTesting, 0, "Fill reads a window's sole input without a listing")
    let handle = try XCTUnwrap(inputs.first?.element)
    field.tap()
    let mixed = app.descendants(matching: .any).matching(NSPredicate(
      format: "elementType IN %@", [XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue]
    ))
    XCTAssertEqual(mixed.element(boundBy: 0).identifier, "inserted-text-view")
    XCTAssertEqual(try handle.snapshot().identifier, "agent-device-hardware-keyboard-input")
  }

  /// A text view that appears during the lookup shifts every index that spans input types. The lookup
  /// still names the field at the point. A sole field stops being the sole input before its snapshot.
  /// With several fields that first snapshot fails, so the text view appears before the second one,
  /// after the fields are listed: two fields are read one by one, and four are pruned by their boxes.
  @MainActor
  func testFillLookupKeepsItsFieldWhenATextViewAppearsBeforeTheRead() throws {
    for (extraFields, filled, snapshot) in [
      (0, "agent-device-hardware-keyboard-input", 1), (1, "agent-device-extra-input-1", 2), (3, "agent-device-extra-input-2", 2),
    ] {
      app.launchArguments = [
        "--agent-device-text-entry-regression", "--agent-device-insert-text-view-on-focus",
        "-agent-device-text-entry-extra-fields", "\(extraFields)",
      ]
      app.launch()
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      let first = app.textFields["agent-device-hardware-keyboard-input"]
      let field = app.textFields[filled]
      XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
      let point = CGPoint(x: field.frame.midX, y: field.frame.midY)

      textInputListingsForTesting = 0
      let inputs = try beforeSnapshot(snapshot, {
        if extraFields > 0 {
          XCTAssertGreaterThan(self.textInputListingsForTesting, 0, "the tree changed before the fields were listed")
        }
        first.tap()
      }) {
        try textInputCandidatesAt(app: app, point: point, contentTranslation: .none, forFill: true)
      }

      XCTAssertTrue(app.textViews["inserted-text-view"].exists, "the tree did not change during the lookup")
      XCTAssertEqual(inputs.map { $0.identity?.identifier }, [filled])
      XCTAssertEqual(try inputs.first?.element.snapshot().identifier, filled)
    }
  }

  /// Runs `change` once, just before the snapshot numbered `number`, from 1, that `body` takes.
  private func beforeSnapshot<T>(_ number: Int, _ change: @escaping () -> Void, _ body: () throws -> T) throws -> T {
    let selector = NSSelectorFromString("snapshotWithError:")
    let method = try XCTUnwrap(class_getInstanceMethod(XCUIElement.self, selector))
    let original = method_getImplementation(method)
    var snapshots = 0
    let hooked = imp_implementationWithBlock({ (target: AnyObject, error: UnsafeMutablePointer<NSError?>?) -> AnyObject? in
      snapshots += 1
      if snapshots == number { change() }
      typealias Read = @convention(c) (AnyObject, Selector, UnsafeMutablePointer<NSError?>?) -> AnyObject?
      return unsafeBitCast(original, to: Read.self)(target, selector, error)
    } as @convention(block) (AnyObject, UnsafeMutablePointer<NSError?>?) -> AnyObject?)
    method_setImplementation(method, hooked)
    defer {
      method_setImplementation(method, original)
      imp_removeBlock(hooked)
    }
    return try body()
  }
#endif

  /// After a focus tap raises the software keyboard, stabilization takes focus from the tapped
  /// input's own read before it asks for the keyboard. While the keyboard is presented, the keyboard
  /// query blocks and then finds none. The keyboard is already up here, so asking it first confirms
  /// focus from the keyboard's arrival instead.
  @MainActor
  func testFocusStabilizationAsksTheTappedInputBeforeTheKeyboard() throws {
    app.launchArguments = ["--agent-device-text-entry-regression", "--agent-device-text-entry-soft-keyboard"]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    field.tap()
    try XCTSkipUnless(
      app.keyboards.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout),
      "software keyboard is down: this simulator cannot show the keyboard a focus tap raises"
    )

    let stabilized = stabilizeTextInputBeforeTyping(app: app, target: field, contentTranslation: .none, keyboardVisibleBeforeTap: false)

    guard case .inputReportsKeyboardFocus(let read) = stabilized.evidence else {
      return XCTFail("focus confirmed by \(stabilized.evidence?.name ?? "nothing"), not by the tapped input")
    }
    XCTAssertEqual(read.snapshot?.frame, field.frame)
  }

  /// A fill whose focus tap raises the software keyboard hands the read that confirmed focus to the
  /// entry as its first read. The fixture counts queries as in
  /// `testFillReadsEachResolvedFieldThroughOneSnapshot`: this fill made 17, and 19 when the focus step
  /// or the entry read the input again. A read costs two queries. A keyboard that arrives before the
  /// field reports focus ends the poll without handing its read on, so the entry reads the input
  /// again and the fill makes 19 by design, and each poll before the last adds two more queries. The
  /// test skips unless the focus step's log line records `input-reports-keyboard-focus` on its first
  /// poll, so its budget holds only for the route it is about.
  @MainActor
  func testFillThatRaisesTheSoftwareKeyboardReusesTheReadThatConfirmedFocus() throws {
    app.launchArguments = [
      "--agent-device-text-entry-regression",
      "--agent-device-text-entry-soft-keyboard",
      "--agent-device-text-entry-counts-value-reads",
    ]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    XCTAssertFalse(isKeyboardVisible(app: app))
    let valueReads = app.staticTexts["agent-device-text-entry-value-reads"]
    let frame = field.frame
    let fill = try runnerCommandFixture(
      #"{"command":"type","commandId":"fill-raises-keyboard","text":"hello","textEntryMode":"replace","x":\#(frame.midX),"y":\#(frame.midY)}"#
    )

    let readsBefore = try XCTUnwrap(Int(valueReads.label))
    let fillStartedAt = Date()
    let response = try executeTypeCommand(activeApp: app, command: fill)
    let readsAfter = try XCTUnwrap(Int(valueReads.label))

    try XCTSkipUnless(
      app.keyboards.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout),
      "software keyboard is down: this simulator did not raise the keyboard the focus tap asked for"
    )
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(response.data?.textEntryRoute, "xctest-element")
    XCTAssertEqual(valueReads.value as? String, "hello")
    let focus = try XCTUnwrap(loggedTextEntryFocus(since: fillStartedAt), "the focus step logged no evidence line")
    try XCTSkipUnless(
      focus.evidence == TextEntryFocusEvidence.inputReportsKeyboardFocusName && focus.polls == 1,
      "focus was confirmed by \(focus.evidence) after \(focus.polls) polls, which reads the input more than once by design"
    )
    XCTAssertLessThanOrEqual(readsAfter - readsBefore, 17)
  }

  /// The last evidence line the focus step logged after `start`, read from this process's unified log.
  private func loggedTextEntryFocus(since start: Date) throws -> (evidence: String, polls: Int)? {
    let store = try OSLogStore(scope: .currentProcessIdentifier)
    let marker = TextEntryFocusEvidence.logMarker
    return try store.getEntries(at: store.position(date: start))
      .compactMap { ($0 as? OSLogEntryLog)?.composedMessage }
      .compactMap { message -> (evidence: String, polls: Int)? in
        guard let range = message.range(of: marker) else { return nil }
        let fields = message[range.upperBound...].components(separatedBy: " polls=")
        guard fields.count == 2, let polls = Int(fields[1]) else { return nil }
        return (fields[0], polls)
      }
      .last
  }
#endif
}
