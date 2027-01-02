import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
#if targetEnvironment(simulator)
  @MainActor
  func testFieldThatKeepsItsCaretAtTheEndUsesTheXCTestRoute() throws {
    guard #available(iOS 27.1, *) else { throw XCTSkip("Requires iOS 27.1") }
    let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-witness-caret-at-end"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()
    let response = try executeWitnessEntry(field, text: "birch", fieldEdits: true)
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(field.value as? String, "birch")
    XCTAssertGreaterThan(try textEntryWitnessCounts().selections, 0)
  }

  @MainActor
  func testFieldEditsFailWhenTheAppRestoresTheOldTextAndPassWhenItAnswersWithTheSameValue() throws {
    guard #available(iOS 27.1, *) else { throw XCTSkip("Requires iOS 27.1") }
    for (behavior, text, value, ok) in [("restores-old-text", "+48", "seedvalue48", false), ("price", "$12.34", "$12.34", true)] {
      let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-witness-\(behavior)"])
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      field.tap()
      let response = try executeWitnessEntry(field, text: text, fieldEdits: true)
      XCTAssertEqual(response.ok, ok, String(describing: response.error))
      XCTAssertEqual(response.error?.code, ok ? nil : "TEXT_ENTRY_MISMATCH")
      XCTAssertEqual(field.value as? String, value)
      XCTAssertEqual(try textEntryWitnessCounts().selections, 0)
    }
  }

  @MainActor
  func testFieldThatMovesTheFocusWhenSelectedLeavesTheOtherFieldAlone() throws {
    guard #available(iOS 27.1, *) else { throw XCTSkip("Requires iOS 27.1") }
    let field = try launchTextEntryWitness(extra: [
      "--agent-device-text-entry-moves-on-focus", "--agent-device-text-entry-witness-selection-moves-focus",
    ])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()
    let response = try executeWitnessEntry(field, text: "birch", fieldEdits: true)
    let neighbour = app.textFields["agent-device-text-entry-neighbour"]
    XCTAssertEqual(response.error?.code, TextEntryFailure.clearNotObserved.wireCode)
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: neighbour))
    XCTAssertEqual(neighbour.value as? String, "neighbour")
    XCTAssertEqual(field.value as? String, "stale")
    XCTAssertEqual(try textEntryWitnessCounts().selections, 0)
  }

  @MainActor
  func testSimulatorFieldEditsReplaceWithoutCommandAAndRespectRefusedEdits() throws {
    guard #available(iOS 27.1, *) else { throw XCTSkip("Requires iOS 27.1") }
    for (prefilled, refuse) in [(true, false), (true, true), (false, true)] {
      let extra = refuse ? ["--agent-device-text-entry-witness-refuse-edits"] : ["--agent-device-text-entry-witness-placeholder"]
      let field = try launchTextEntryWitness(prefilled: prefilled, extra: extra)
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      field.tap()
      if !refuse { field.typeText("x") }
      let keyboardWasVisible = isKeyboardVisible(app: app)
      let original = field.value as? String
      let response = try executeWitnessEntry(field, text: "café🍏", fieldEdits: true)
      XCTAssertEqual(response.ok, !refuse, String(describing: response.error))
      XCTAssertEqual(field.value as? String, refuse ? original : "café🍏")
      if keyboardWasVisible { XCTAssertTrue(isKeyboardVisible(app: app)) }
      let counts = try textEntryWitnessCounts()
      XCTAssertEqual(counts.selections, 0)
      if refuse {
        XCTAssertEqual(response.error?.code, "TEXT_ENTRY_MISMATCH")
        XCTAssertEqual(counts.rejected, "café🍏".count)
      } else {
        XCTAssertEqual(counts.rejected, 0)
      }
    }
  }
#endif

  @MainActor
  func testFocusedReplacementAndClearDispatchNoFocusOrCaretTap() throws {
    for (prefilled, text) in [(false, "hello"), (true, "hello"), (true, "")] {
      let field = try launchTextEntryWitness(prefilled: prefilled)
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      field.tap()
      XCTAssertTrue(keyboardFocusConfirmed(app: app, element: field))
      XCTAssertEqual(try textEntryWitnessCounts().taps, 1)

      let counts = try assertWitnessEntry(field, text: text)
      XCTAssertEqual(counts.taps, 1)
      XCTAssertEqual(counts.selections, prefilled ? 1 : 0)
      XCTAssertEqual(counts.rejected, 0)
    }
  }

  @MainActor
  func testReplacementReadsFocusAgainAfterAnotherInputTakesIt() throws {
    let field = try launchTextEntryWitness(extra: ["--agent-device-text-entry-moves-on-focus"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()
    XCTAssertTrue(try executeWitnessEntry(field, text: "first").ok)
    let neighbour = app.textFields["agent-device-text-entry-neighbour"]
    neighbour.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: neighbour))
    XCTAssertFalse(keyboardFocusConfirmed(app: app, element: field))

    let response = try executeWitnessEntry(field, text: "second")

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "second")
    XCTAssertEqual(neighbour.value as? String, "neighbour")
#if targetEnvironment(simulator)
    XCTAssertEqual(try textEntryWitnessCounts().taps, 2)
#else
    XCTAssertEqual(try textEntryWitnessCounts().taps, 3)
#endif
  }

  @MainActor
  func testFocusedUnidentifiedReplacementKeepsTheFocusTap() throws {
    let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-unnamed-input"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: field))

    let counts = try assertWitnessEntry(field, text: "hello")

#if targetEnvironment(simulator)
    XCTAssertEqual(counts.taps, 2)
#else
    XCTAssertEqual(counts.taps, 3)
#endif
  }

  @MainActor
  func testNewlyFocusedReplacementDefersCaretWhenSimulatorConfirmsFocus() throws {
    let field = try launchTextEntryWitness(prefilled: true)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertFalse(keyboardFocusConfirmed(app: app, element: field))

    let counts = try assertWitnessEntry(field, text: "hello")
#if targetEnvironment(simulator)
    XCTAssertEqual(counts.taps, 1)
    XCTAssertEqual(counts.selections, 1)
#else
    XCTAssertEqual(counts.taps, 2)
#endif
  }

  /// A custom input can leave focus to an element inside it, and XCTest types into it all the same.
  @MainActor
  func testAnInputWhoseDescendantHasKeyboardFocusHoldsIt() {
    for (inner, held) in [(true, true), (false, false)] {
      let editor = ElementAttributesFixture(.other, .zero)
      editor.hasKeyboardFocus = NSNumber(value: inner)
      let input = ElementAttributesFixture(.textView, .zero, children: [editor])
      input.hasKeyboardFocus = false
      XCTAssertEqual(holdsKeyboardFocus(input), held)
    }
    XCTAssertTrue(holdsKeyboardFocus(ElementAttributesFixture(.textView, .zero)), "an unanswered key is no refusal")
  }

  @MainActor
  func testTheLastReadDecidesTheFocusWaitOfAnUnfocusedInput() throws {
    let field = try launchTextEntryWitness()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let unfocused = try XCTUnwrap(ResolvedTextEntryInput(reading: field, contentTranslation: .none))
    let target = TextEntryTarget(element: field, refreshPoint: nil, contentTranslation: .none)
    var reads = 0
    var flaky = TextEntryReader(target: target) { _ in
      reads += 1
      return reads == 2 ? nil : unfocused
    }
    XCTAssertThrowsError(try requireKeyboardFocus(&flaky)) { XCTAssertTrue($0 is TextEntryFocusNotConfirmed) }
    XCTAssertGreaterThan(reads, 2)

    reads = 0
    var stopsAnswering = TextEntryReader(target: target) { _ in
      reads += 1
      return reads == 1 ? unfocused : nil
    }
    XCTAssertNoThrow(try requireKeyboardFocus(&stopsAnswering))
    XCTAssertGreaterThan(reads, 2)

    var unreadable = TextEntryReader(target: target) { _ in nil }
    XCTAssertNoThrow(try requireKeyboardFocus(&unreadable))
  }

  /// #5658: without focus XCTest refuses every key and ends the runner session, so the fill types
  /// nothing and names the focus, with the software keyboard up or down and with old text or none.
  @MainActor
  func testFillIntoAnUnnamedFieldThatNeverTakesFocusRefusesBeforeTheFirstKey() throws {
    for (keyboardUp, prefilled) in [(true, true), (false, true), (false, false)] {
      let neighbourArguments = keyboardUp
        ? ["--agent-device-text-entry-moves-on-focus", "--agent-device-text-entry-soft-keyboard"] : []
      let field = try launchTextEntryWitness(prefilled: prefilled, extra: neighbourArguments + [
        "--agent-device-text-entry-unnamed-input", "--agent-device-text-entry-witness-refuse-focus",
      ])
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      let neighbour = app.textFields["agent-device-text-entry-neighbour"]
      if keyboardUp { neighbour.tap() }
      let before = app.staticTexts["agent-device-text-entry-value-reads"].value as? String
      let failures = currentXCTestFailureCount()

      let response = try executeWitnessEntry(field, text: "hello")

      XCTAssertFalse(didRecordXCTestFailure(since: failures))
      XCTAssertEqual(response.error?.code, TextEntryFailure.focusTapMissed.wireCode)
      XCTAssertEqual(response.error?.message, TextEntryFailure.focusTapMissed.message)
      XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, before)
      if keyboardUp { XCTAssertEqual(neighbour.value as? String, "neighbour") }
    }
  }

  @MainActor
  func testFocusedAppendKeepsItsFocusTap() throws {
    let field = try launchTextEntryWitness()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()

    let response = try executeWitnessEntry(field, text: "hello", mode: "append")

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "hello")
    XCTAssertEqual(try textEntryWitnessCounts().taps, 2)
    XCTAssertEqual(try textEntryWitnessCounts().selections, 0)
  }

  @MainActor
  func testFocusedClearMovesCaretForRejectedSelectAllDeletion() throws {
    for text in ["", "hello"] {
      let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-witness-refuse-selection"])
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      field.tap()

      let counts = try assertWitnessEntry(field, text: text)
      XCTAssertEqual(counts.taps, 2)
      XCTAssertGreaterThan(counts.rejected, 0)
    }
  }

#if targetEnvironment(simulator)
  @MainActor
  func testUnnamedFieldMovingOnFocusClearsWithoutACaretTap() throws {
    let field = try launchTextEntryWitness(extra: [
      "--agent-device-text-entry-unnamed-input",
      "--agent-device-text-entry-moves-on-focus",
      "--agent-device-text-entry-soft-keyboard",
    ])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let before = field.frame
    XCTAssertEqual(field.value as? String, "stale")
    XCTAssertFalse(keyboardFocusConfirmed(app: app, element: field))

    let counts = try assertWitnessEntry(field, text: "hello")

    XCTAssertLessThan(field.frame.minY, before.minY)
    XCTAssertEqual(counts.taps, 1)
    XCTAssertGreaterThan(counts.selections, 0)
    XCTAssertEqual(app.textFields["agent-device-text-entry-neighbour"].value as? String, "neighbour")
  }

  @MainActor
  private func newlyFocusedClearTarget(_ field: XCUIElement) throws -> TextEntryTarget {
    field.tap()
    let initial = try XCTUnwrap(ResolvedTextEntryInput(reading: field, contentTranslation: .none))
    return TextEntryTarget(
      element: field, refreshPoint: nil, contentTranslation: .none,
      clearPreparation: .recheckFocus, postFocusRead: initial
    )
  }

  @MainActor
  func testConfirmedEmptyClearNeedsNoFocusRecheck() throws {
    let field = try launchTextEntryWitness()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let target = try newlyFocusedClearTarget(field)
    var reader = TextEntryReader(target: target) { _ in
      XCTFail("An empty field needs no clear keys or focus recheck")
      return nil
    }
    XCTAssertNil(try clearTextInput(app: app, reader: &reader, endsEntry: true))
  }

  // The live value is the same for an empty field and for one whose text is its placeholder string.
  @MainActor
  func testFillTellsTextThatReadsLikeThePlaceholderFromAnEmptyField() throws {
    for (prefilled, text) in [(true, ""), (true, "hello"), (true, "seedvalue"), (false, ""), (false, "hello"), (false, "seedvalue")] {
      let field = try launchTextEntryWitness(
        prefilled: prefilled, extra: ["--agent-device-text-entry-witness-placeholder"]
      )
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      XCTAssertEqual(field.value as? String, "seedvalue")

      let counts = try assertWitnessEntry(field, text: text)

      XCTAssertEqual(counts.selections > 0, prefilled, "prefilled=\(prefilled) text=\(text)")
    }
  }

  @MainActor
  func testClearThatLeavesThePlaceholderStringIsUnconfirmed() throws {
    let field = try launchTextEntryWitness(prefilled: true, extra: [
      "--agent-device-text-entry-witness-placeholder", "--agent-device-text-entry-witness-refuse-edits",
    ])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }

    let response = try executeWitnessEntry(field, text: "")

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(response.data?.verification, "unconfirmed")
    XCTAssertEqual(response.data?.after, "seedvalue")
  }

  @MainActor
  func testClearUsesTheRefreshedFieldAndValueTogether() throws {
    let field = try launchTextEntryWitness(prefilled: true)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let target = try newlyFocusedClearTarget(field)
    field.typeText("!")
    var reads = 0
    var reader = TextEntryReader(target: target) { bound in
      reads += 1
      return try self.resolveTextEntryInput(app: self.app, target: bound)
    }
    let fresh = try XCTUnwrap(reader.inputForClear(using: self))
    let value = "seedvalue!"
    XCTAssertEqual(fresh.value, .text(value))
    XCTAssertEqual(fresh.input.snapshot?.value as? String, value)
    XCTAssertEqual(try reader.input()?.snapshot?.value as? String, value)
    XCTAssertEqual(reads, 1)
  }

  @MainActor
  func testSimulatorFillChecksFocusAfterKeyboardObservationBeforeSelecting() throws {
    try assertFillStopsWhenFocusMovesBeforeSelection(extra: [])
  }

  @MainActor
  func testUnnamedFieldLosingFocusBeforeClearDoesNotRetapOrEdit() throws {
    try assertFillStopsWhenFocusMovesBeforeSelection(extra: ["--agent-device-text-entry-unnamed-input"])
  }

  @MainActor
  private func assertFillStopsWhenFocusMovesBeforeSelection(extra: [String]) throws {
    let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-moves-on-focus"] + extra)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let neighbour = app.textFields["agent-device-text-entry-neighbour"]
    textEntryKeyboardSettleReadForTesting = {
      neighbour.tap()
      return nil
    }
    defer { textEntryKeyboardSettleReadForTesting = nil }

    let response = try executeWitnessEntry(field, text: "replacement")

    XCTAssertEqual(response.error?.code, TextEntryFailure.clearNotObserved.wireCode)
    let counts = try textEntryWitnessCounts()
    XCTAssertEqual(counts.taps, 1)
    XCTAssertEqual(counts.selections, 0)
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: neighbour))
    XCTAssertEqual(field.value as? String, "stale")
    XCTAssertEqual(neighbour.value as? String, "neighbour")
  }

  @MainActor
  private func typeNowCountingNotificationQueries(bundleId: String) throws -> (Response, Int) {
    let type = try runnerCommandFixture(
      #"{"command":"type","appBundleId":"\#(bundleId)","text":"Now","textEntryMode":"append"}"#
    )
    let selector = #selector(XCUIElementQuery.matching(identifier:))
    let method = try XCTUnwrap(class_getInstanceMethod(XCUIElementQuery.self, selector))
    let original = method_getImplementation(method)
    typealias Match = @convention(c) (AnyObject, Selector, NSString) -> XCUIElementQuery
    let match = unsafeBitCast(original, to: Match.self)
    var queries = 0
    let counted = imp_implementationWithBlock({ (query: AnyObject, identifier: NSString) -> XCUIElementQuery in
      if identifier == "notification-expanded-view" { queries += 1 }
      return match(query, selector, identifier)
    } as @convention(block) (AnyObject, NSString) -> XCUIElementQuery)
    method_setImplementation(method, counted)
    defer {
      method_setImplementation(method, original)
      imp_removeBlock(counted)
    }
    let response = try executeAccepted(command: type)
    return (response, queries)
  }

  @MainActor
  func testTypeIntoFocusedAppFieldSkipsNotificationQuery() throws {
    let field = try launchTextEntryWitness()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let bundleId = "com.callstack.agentdevice.runner"
    mainOwned.app = app
    mainOwned.bundleId = bundleId
    field.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: field))
    rememberTextEntryTap(field)

    let (typed, queries) = try typeNowCountingNotificationQueries(bundleId: bundleId)
    XCTAssertTrue(typed.ok, String(describing: typed.error))
    XCTAssertEqual(queries, 0)
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "Now")
  }

  @MainActor
  func testTypeReachesTheNotificationReplyAndLeavesTheAppFieldAlone() throws {
    try assertNotificationReply(.foreground)
  }

  @MainActor
  func testNotificationReplyTakesPrecedenceOverAnUnfocusedAppTap() throws {
    try assertNotificationReply(.staleTap)
  }

  @MainActor
  func testNotificationReplyDoesNotActivateTheBackgroundSessionApp() throws {
    try assertNotificationReply(.background)
  }

  @MainActor
  func testUnreadableNotificationReplyDoesNotActivateOrEditTheApp() throws {
    try assertNotificationReply(.unreadableWindows)
  }

  /// A SpringBoard session passes `springboard` as its app for every fill, so an ordinary target there
  /// resolves as in any other app. The fixture app stands in for SpringBoard.
  @MainActor
  func testSpringboardSessionFillWithoutAnElementResolvesTheInputAtItsPoint() throws {
    let field = try launchTextEntryWitness(prefilled: true)
    let realSpringboard = springboard
    springboard = app
    defer {
      springboard = realSpringboard
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    field.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: springboard, element: field))
    let frame = field.frame

    let result = try typeTextReliably(
      app: springboard,
      target: TextEntryTarget(
        element: nil,
        refreshPoint: CGPoint(x: frame.midX, y: frame.midY),
        contentTranslation: .none,
        inputAtRefreshPoint: try requireTextInputAtPoint(app: springboard, x: frame.midX, y: frame.midY)
      ),
      text: "fresh",
      delaySeconds: 0,
      repairMode: .replacement,
      xCTestUnavailable: true,
      synthesizer: PrivateXCTestTextEntrySynthesizer()
    )

    XCTAssertNil(result.failure)
    XCTAssertEqual(field.value as? String, "fresh")
  }

  /// A reply target whose field is gone refuses, although another search would reach an input with the
  /// same identity. The mark stays when the target moves to a resolved input.
  @MainActor
  func testNotificationReplyTargetRefusesWhenItsFieldIsGone() throws {
    let field = try launchTextEntryWitness()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: field))
    let input = try XCTUnwrap(ResolvedTextEntryInput(reading: field, contentTranslation: .none))
    func goneTarget(_ origin: TextEntryTarget.Origin) -> TextEntryTarget {
      TextEntryTarget(
        element: app.textFields["agent-device-gone-reply"],
        refreshPoint: nil,
        origin: origin,
        contentTranslation: .none,
        boundIdentity: input.identity
      )
    }

    XCTAssertNotNil(try resolveTextEntryInput(app: app, target: goneTarget(.commandPoint)))
    let reply = goneTarget(.notificationReply)
    XCTAssertNil(try resolveTextEntryInput(app: app, target: reply))
    XCTAssertEqual(reply.withResolvedInput(input).origin, .notificationReply)
  }

  private enum ReplyScenario { case foreground, staleTap, background, unreadableWindows }

  @MainActor
  private func assertNotificationReply(_ scenario: ReplyScenario) throws {
    let background = scenario == .background || scenario == .unreadableWindows
    let flags = ["--agent-device-text-entry-notification"] + (background ? ["--background-reply"] : [])
    let field = try launchTextEntryWitness(extra: flags)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let bundleId = "com.callstack.agentdevice.runner"
    mainOwned.app = app
    mainOwned.bundleId = bundleId
    let banner = springboard.descendants(matching: .any).matching(
      NSPredicate(format: "identifier == %@ AND label CONTAINS %@", "NotificationShortLookView", "Reply test")
    ).firstMatch
    let deadline = Date().addingTimeInterval(appExistenceTimeout)
    let ready = background ? app.staticTexts["Ready to background"] : banner
    while Date() < deadline, !ready.exists {
      if springboard.alerts.firstMatch.exists {
        let alert = try requireResolvedAlert(deadline: deadline)
        let response = try handleAlert(alert, action: "accept", deadline: deadline)
        XCTAssertTrue(response.ok, String(describing: response.error))
      }
      sleepFor(TextEntryTiming.pollInterval)
    }
    guard ready.exists else { return XCTFail("The reply fixture did not start") }
    XCTAssertEqual(field.value as? String, "draft")
    if scenario == .staleTap {
      field.tap()
      rememberTextEntryTap(field)
    }
    if background {
      XCUIDevice.shared.press(.home)
      XCTAssertTrue(app.wait(for: .runningBackground, timeout: appExistenceTimeout))
    }
    guard banner.waitForFixtureExistence(timeout: appExistenceTimeout) else { return XCTFail("Missing Reply test banner") }
    banner.press(forDuration: 1)
    let reply = springboard.buttons["Reply"]
    if reply.exists { reply.tap() }
    let input = springboard.windows.containing(.button, identifier: "Send").textViews.element
    let focusDeadline = Date().addingTimeInterval(appExistenceTimeout)
    while true {
      if input.exists, let snapshot = try? input.snapshot(), snapshotHasKeyboardFocus(snapshot) { break }
      guard Date() < focusDeadline else { return XCTFail("Reply did not take keyboard focus") }
      sleepFor(TextEntryTiming.pollInterval)
    }
    if scenario == .staleTap {
      XCTAssertEqual(keyboardFocus(of: try field.snapshot()), false)
    }
    XCTAssertEqual(app.state == .runningForeground, !background)

    if scenario == .unreadableWindows {
      let type = try runnerCommandFixture(
        #"{"command":"type","appBundleId":"\#(bundleId)","text":"Now","textEntryMode":"append","litPanel":{"displayId":1,"widthPt":393,"heightPt":852}}"#
      )
      let before = input.value as? String
      litPanelWindowWalkIssueForTesting = true
      defer { litPanelWindowWalkIssueForTesting = false }
      let response = try executeAccepted(command: type)
      XCTAssertFalse(response.ok)
      XCTAssertEqual(response.error?.code, TextEntryFailure.notFocused.wireCode)
      XCTAssertNil(response.data?.targetActivation)
      XCTAssertNotEqual(app.state, .runningForeground)
      XCTAssertTrue(input.exists)
      if input.exists { XCTAssertEqual(input.value as? String, before) }
      app.activate()
      XCTAssertEqual(field.value as? String, "draft")
      return
    }

    let (typed, queries) = try typeNowCountingNotificationQueries(bundleId: bundleId)
    XCTAssertGreaterThan(queries, 0)
    XCTAssertNil(typed.data?.targetActivation)
    XCTAssertTrue(typed.ok, String(describing: typed.error))
    if background { XCTAssertNotEqual(app.state, .runningForeground) }
    guard typed.ok else { return }
    XCTAssertEqual(input.value as? String, "Now")
    springboard.buttons["Send"].tap()
    if background {
      XCTAssertNotEqual(app.state, .runningForeground)
      app.activate()
    }
    XCTAssertTrue(app.staticTexts["Reply: Now"].waitForFixtureExistence(timeout: appExistenceTimeout))
    XCTAssertEqual(field.value as? String, "draft")
  }

  @MainActor
  func testSimulatorFillWhoseTouchLeavesTheNeighbourFocusedDoesNotEdit() throws {
    let field = try launchTextEntryWitness(extra: ["--agent-device-text-entry-moves-on-focus"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let neighbour = app.textFields["agent-device-text-entry-neighbour"]
    neighbour.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: neighbour))
    var contacts = 0
    let restore = try replaceSimulatorTouchPreparation { _, _, _, _, _ in
      contacts += 1
      return RunnerSimulatorTouchDouble()
    }
    defer { restore() }

    let response = try executeWitnessEntry(field, text: "replacement")

    XCTAssertEqual(response.error?.code, TextEntryFailure.notFocused.wireCode)
    XCTAssertEqual(contacts, 1)
    XCTAssertEqual(try textEntryWitnessCounts().taps, 0)
    XCTAssertEqual(field.value as? String, "stale")
    XCTAssertEqual(neighbour.value as? String, "neighbour")
  }

  /// A contact that returns late still focused the field, so the fill confirms that focus and types.
  @MainActor
  func testSimulatorFillConfirmsFocusAfterAContactThatReturnsLate() throws {
    let field = try launchTextEntryWitness(prefilled: true)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertFalse(keyboardFocusConfirmed(app: app, element: field))
    var contacts = 0
    let restore = try replaceSimulatorTouchPreparation { _, _, _, _, original in
      contacts += 1
      return (original() as? RunnerSimulatorTouch).map(LateReturningSimulatorTouch.init)
    }
    defer { restore() }

    let response = try executeWitnessEntry(field, text: "hello")

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(contacts, 1)
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "hello")
  }

  @MainActor
  func testPacedReplacementReportsPartialEntryWhenTheFirstCharacterResignsFocus() throws {
    let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-witness-resign-on-insert"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()
    let failures = currentXCTestFailureCount()
    let response = try executeWitnessEntry(field, text: "hello", delayMs: 150)
    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, TextEntryFailure.commitNotObserved.wireCode)
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "h")
  }

  @MainActor
  func testMissingTerminalReadKeepsTheFocusRequirementForTheNextPost() throws {
    let field = try launchTextEntryWitness(prefilled: true)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let unfocused = try XCTUnwrap(ResolvedTextEntryInput(reading: field, contentTranslation: .none))
    XCTAssertFalse(keyboardFocusConfirmed(app: app, element: field))
    let target = TextEntryTarget(
      element: field, refreshPoint: nil, contentTranslation: .none,
      boundIdentity: try XCTUnwrap(unfocused.identity)
    )
    var reads = 0
    var reader = TextEntryReader(target: target) { bound in
      XCTAssertEqual(bound.boundIdentity, unfocused.identity)
      reads += 1
      return reads == 1 ? nil : unfocused
    }
    reader.focusedClear = (ClearKeys.xCTest.name, 4)
    XCTAssertNil(try inputForTextPost(&reader))
    XCTAssertNotNil(try reader.input()) // The replacement baseline re-resolves the field.
    XCTAssertThrowsError(try inputForTextPost(&reader)) { XCTAssertTrue($0 is ClearFocusLost) }
    XCTAssertEqual(reads, 2)

    // The repair clear sees no field. The next read finds it again without focus.
    reader.dispatch {}
    reads = 0
    let failures = currentXCTestFailureCount()
    let repair = try repairAppendTextEntry(app: app, reader: &reader, expectedText: "seedvalue!")
    XCTAssertEqual(repair.failure, .commitNotObserved)
    XCTAssertFalse(repair.repaired)
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
    XCTAssertEqual(reads, 2)
    XCTAssertEqual(field.value as? String, "seedvalue")
  }

  @MainActor
  func testAppendRepairReportsUnconfirmedCommitWhenDeleteResignsFocus() throws {
    let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-witness-resign-on-empty"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: field))
    try assertAppendRepairIsUnconfirmed(field, clearPreparation: .alreadyFocused)
    XCTAssertFalse(keyboardFocusConfirmed(app: app, element: field))
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "")
  }

  /// The append already typed, so a repair that finds no focus must not say that nothing was typed.
  @MainActor
  func testAppendRepairWithoutFocusReportsUnconfirmedCommit() throws {
    let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-witness-refuse-focus"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    try assertAppendRepairIsUnconfirmed(field, clearPreparation: .positionCaret)
    XCTAssertEqual(field.value as? String, "seedvalue")
  }

  @MainActor
  private func assertAppendRepairIsUnconfirmed(_ field: XCUIElement, clearPreparation: ClearPreparation) throws {
    let target = TextEntryTarget(
      element: field, refreshPoint: nil, contentTranslation: .none,
      clearPreparation: clearPreparation
    )
    var reader = TextEntryReader(target: target) { try self.resolveTextEntryInput(app: self.app, target: $0) }
    let failures = currentXCTestFailureCount()
    let repair = try repairAppendTextEntry(app: app, reader: &reader, expectedText: "seedvalue!")
    XCTAssertEqual(repair.failure, .commitNotObserved)
    XCTAssertFalse(repair.repaired)
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
  }

  /// The deletes went out while the masked field had focus; every later read says that it lost it.
  @MainActor
  func testMaskedClearThatLosesFocusAfterItsDeletesReportsTheClear() throws {
    app.launchArguments = [
      "--agent-device-text-entry-regression", "--agent-device-text-entry-secure-entry", "--agent-device-text-entry-prefilled",
    ]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let field = app.secureTextFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let unfocused = try XCTUnwrap(ResolvedTextEntryInput(reading: field, contentTranslation: .none))
    field.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: field))
    let target = TextEntryTarget(
      element: field, refreshPoint: nil, contentTranslation: .none,
      postFocusRead: ResolvedTextEntryInput(reading: field, contentTranslation: .none)
    )
    var reader = TextEntryReader(target: target) { _ in unfocused }

    XCTAssertEqual(try clearTextInput(app: app, reader: &reader, endsEntry: false), .clearNotObserved)
    XCTAssertEqual(maskedTextShown(by: try XCTUnwrap(ResolvedTextEntryInput(reading: field, contentTranslation: .none))), .empty)
  }

  @MainActor
  func testUnavailableKeyboardUsesXCTestAndStopsIfDeleteResignsFocus() throws {
    let method = try XCTUnwrap(class_getClassMethod(RunnerSimulatorKeyboard.self, NSSelectorFromString("prepareWithFailure:")))
    var attempts = 0
    let stub = imp_implementationWithBlock({ (
      _: AnyObject, failure: AutoreleasingUnsafeMutablePointer<NSString?>
    ) -> AnyObject? in
      attempts += 1
      failure.pointee = "no keyboard service in fixture"
      return nil
    } as @convention(block) (AnyObject, AutoreleasingUnsafeMutablePointer<NSString?>) -> AnyObject?)
    let original = method_setImplementation(method, stub)
    defer {
      method_setImplementation(method, original)
      imp_removeBlock(stub)
    }

    for (extra, expected, rejected) in [
      ([], "hello", 0),
      (["--agent-device-text-entry-witness-resign-on-empty"], "", 0),
      (["--agent-device-text-entry-witness-refuse-edits",
        "--agent-device-text-entry-witness-resign-on-fourth-refusal"], "seedvalue", 4)
    ] {
      let field = try launchTextEntryWitness(prefilled: true, extra: extra)
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      field.tap()
      let failures = currentXCTestFailureCount()
      attempts = 0
      let response = try executeWitnessEntry(field, text: "hello")
      XCTAssertEqual(attempts, 1)
      XCTAssertEqual(response.ok, extra.isEmpty, String(describing: response.error))
      if !extra.isEmpty {
        XCTAssertEqual(response.error?.code, TextEntryFailure.clearNotObserved.wireCode)
        XCTAssertFalse(keyboardFocusConfirmed(app: app, element: field))
      }
      XCTAssertFalse(didRecordXCTestFailure(since: failures))
      XCTAssertTrue(field.exists)
      let readback = try XCTUnwrap(app.staticTexts["agent-device-text-entry-value-reads"].value as? String)
      XCTAssertEqual(readback, expected)
      NSLog("Keyboard fallback witness ok=%@ readback='%@'", String(response.ok), readback)
      XCTAssertEqual(try textEntryWitnessCounts().rejected, rejected)
    }
  }

  @MainActor
  func testSimulatorFillRefusesWhenDeleteRemovesTheFieldBeforeReplacement() throws {
    let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-populated-successor"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: field))
    let failures = currentXCTestFailureCount()

    let response = try executeWitnessEntry(field, text: "hello")

    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, TextEntryFailure.clearNotObserved.wireCode)
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
    XCTAssertFalse(field.exists)
    XCTAssertEqual(app.textFields["agent-device-auto-submit-next-screen-input"].value as? String, "next screen value")
  }

  /// A HID clear whose field loses focus after a refused pass stops with the old text in place, so
  /// the fill refuses and types nothing after it.
  @MainActor
  func testSimulatorClearThatLosesFocusRefusesWithoutTyping() throws {
    let field = try launchTextEntryWitness(
      prefilled: true,
      extra: ["--agent-device-text-entry-witness-refuse-selection", "--agent-device-text-entry-witness-resign-on-refusal"]
    )
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()

    let response = try executeWitnessEntry(field, text: "hello")

    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, TextEntryFailure.clearNotObserved.wireCode)
    let value = try XCTUnwrap(field.value as? String)
    XCTAssertFalse(value.isEmpty)
    XCTAssertTrue("seedvalue".hasPrefix(value), value)
  }
#endif

  @MainActor
  func testFocusedClearDoesNotContinueIntoAReplacementInput() throws {
    let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-populated-successor"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()
    let failures = currentXCTestFailureCount()

    let response = try executeWitnessEntry(field, text: "")

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
    XCTAssertEqual(app.textFields["agent-device-auto-submit-next-screen-input"].value as? String, "next screen value")
    XCTAssertFalse(field.exists)
  }

  @MainActor
  func testFocusedClearReportsRejectedEditsInsteadOfSuccess() throws {
    let field = try launchTextEntryWitness(prefilled: true, extra: ["--agent-device-text-entry-witness-refuse-edits"])
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    field.tap()

    let response = try executeWitnessEntry(field, text: "")

    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, "TEXT_ENTRY_MISMATCH")
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "seedvalue")
    XCTAssertGreaterThan(try textEntryWitnessCounts().rejected, 0)
  }

  @MainActor
  func testLandscapeReplacementDispatchPreservesFocusedAndPenalizedRoutes() throws {
    for orientation in [UIDeviceOrientation.landscapeLeft, .landscapeRight] {
      let field = try launchTextEntryWitness(prefilled: true)
      defer {
        XCUIDevice.shared.orientation = .portrait
        tearDownSynthesizedReplacementField()
      }
      XCUIDevice.shared.orientation = orientation
      let expected = orientation == .landscapeLeft
        ? RunnerInterfaceOrientation.landscapeRight : RunnerInterfaceOrientation.landscapeLeft
      let landscape = XCTNSPredicateExpectation(
        predicate: NSPredicate { _, _ in
          Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: self.app)) == expected
        }, object: app
      )
      XCTAssertEqual(XCTWaiter.wait(for: [landscape], timeout: 5), .completed)
      field.tap()
      let initialTaps = try textEntryWitnessCounts().taps

      let focused = try executeWitnessEntry(field, text: "hello", prepared: true)
      XCTAssertTrue(focused.ok, String(describing: focused.error))
      XCTAssertEqual(try textEntryWitnessCounts().taps, initialTaps)
      XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "hello")

      penalizeSnapshotXCTestChannel(bundleId: nil, reason: "test")
      let penalized = try executeWitnessEntry(field, text: "fresh", prepared: true)
      XCTAssertTrue(penalized.ok, String(describing: penalized.error))
      XCTAssertEqual(penalized.data?.textEntryRoute, "synthesized-first-responder-replacement")
      XCTAssertGreaterThan(try textEntryWitnessCounts().taps, initialTaps)
      XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "fresh")
      let cleared = try executeWitnessEntry(field, text: "", prepared: true)
      XCTAssertTrue(cleared.ok, String(describing: cleared.error))
      XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "")
    }
  }

  @MainActor
  func testFillWithKeyboardDownTypesIntoTheSheetInputNotTheOneItCovers() throws {
    for delayMs in [0, 80] {
      let (foreground, background) = try launchOverlappingSheet()
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      try assertOverlappingSheetFill(foreground: foreground, background: background, delayMs: delayMs)
    }
  }

  @MainActor
  func testFillWithKeyboardUpTypesIntoTheSheetInputNotTheOneItCovers() throws {
    for delayMs in [0, 80] {
      let (foreground, background) = try launchOverlappingSheet()
      defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
      app.textFields["agent-device-overlap-sheet-neighbour"].tap()
      try XCTSkipUnless(
        app.keyboards.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout),
        "software keyboard is down: this simulator cannot exercise the keyboard-visible fill branch"
      )
      try assertOverlappingSheetFill(foreground: foreground, background: background, delayMs: delayMs)
    }
  }

  /// The sheet input refuses focus, so the neighbour that held it keeps it. On either channel the
  /// fill refuses before any clear or typing, which would otherwise reach that neighbour.
  @MainActor
  func testFillRefusesAndKeepsTheFocusedFieldWhenTheSheetInputUnderThePointTakesNoFocus() throws {
    for (penalized, delayMs) in [(false, 0), (true, 0), (true, 80)] {
      let context = "penalized=\(penalized) delayMs=\(delayMs)"
      let (foreground, background) = try launchOverlappingSheet(extra: ["--agent-device-text-entry-overlapping-sheet-refuses-focus"])
      defer { tearDownSynthesizedReplacementField() }
      let neighbour = app.textFields["agent-device-overlap-sheet-neighbour"]
      neighbour.tap()
      XCTAssertTrue(keyboardFocusConfirmed(app: app, element: neighbour), context)
      if penalized { try penalizeOverlappingFixtureChannel() }
      let failures = currentXCTestFailureCount()

      let response = try executeWitnessEntry(foreground, text: "sheetvalue", delayMs: delayMs)

      XCTAssertFalse(response.ok, context)
      XCTAssertEqual(response.error?.code, "TEXT_INPUT_NOT_FOCUSED", context)
      XCTAssertFalse(didRecordXCTestFailure(since: failures), context)
      XCTAssertEqual(foreground.value as? String, "stale", context)
      XCTAssertEqual(background.value as? String, "background", context)
      XCTAssertEqual(neighbour.value as? String, "neighbour", context)
    }
  }

  /// The popover's field covers the fill's point but not the center of the smaller field under it,
  /// so XCTest reports both hittable and size alone picks the field under the popover. On either
  /// channel, with or without that field focused first, the fill types into the popover's field.
  @MainActor
  func testFillAtAPointAPopoverCoversTypesIntoThePopoverFieldNotTheFieldUnderIt() throws {
    for penalized in [false, true] {
      for focusUnderFirst in [false, true] {
        let context = "penalized=\(penalized) focusUnderFirst=\(focusUnderFirst)"
        let (popoverField, partlyCovered, point) = try launchOverlappingPopover()
        defer { tearDownSynthesizedReplacementField() }
        if focusUnderFirst {
          partlyCovered.tap()
          XCTAssertTrue(keyboardFocusConfirmed(app: app, element: partlyCovered), context)
        }
        if penalized { try penalizeOverlappingFixtureChannel() }
        try assertOverlappingPopoverFill(popoverField: popoverField, partlyCovered: partlyCovered, at: point, context: context)
      }
    }
  }

  /// The field under the popover holds focus and is the only input at the point XCTest reports
  /// hittable, while the popover's field, which the tap at the point reaches, takes focus a beat
  /// later. On either channel the fill waits for that focus and types into the popover's field, not
  /// into the field that held focus when the tap was dispatched.
  @MainActor
  func testFillTypesIntoThePopoverFieldThatTakesFocusLateNotTheFieldThatHeldFocus() throws {
    for penalized in [false, true] {
      let context = "penalized=\(penalized)"
      let (popoverField, partlyCovered, point) = try launchOverlappingPopover(coveredLateFocus: true)
      defer { tearDownSynthesizedReplacementField() }
      partlyCovered.tap()
      XCTAssertTrue(keyboardFocusConfirmed(app: app, element: partlyCovered), context)
      if penalized { try penalizeOverlappingFixtureChannel() }
      try assertOverlappingPopoverFill(popoverField: popoverField, partlyCovered: partlyCovered, at: point, context: context)
    }
  }

  /// The sheet's field already holds focus, so the tap at its center moves none. On either channel,
  /// once no input there has taken focus, the fill types into it as the only uncovered input there.
  @MainActor
  func testFillTypesIntoTheFocusedSheetInputWhenTheTapMovesNoFocus() throws {
    for penalized in [false, true] {
      let (foreground, background) = try launchOverlappingSheet()
      defer { tearDownSynthesizedReplacementField() }
      foreground.tap()
      XCTAssertTrue(keyboardFocusConfirmed(app: app, element: foreground), "penalized=\(penalized)")
      if penalized { try penalizeOverlappingFixtureChannel() }
      try assertOverlappingSheetFill(foreground: foreground, background: background, delayMs: 0)
    }
  }

  /// Private synthesis clears the popover's field, which the tap at the point reached, and is gone
  /// before the text is posted. Another lookup and tap at that point would find both fields
  /// hittable and the popover's field already focused, so it would refuse on the emptied field; the
  /// fallback types into the bound field instead.
  @MainActor
  func testFillWhoseSynthesisStopsAfterTheClearTypesIntoTheBoundPopoverField() throws {
    let (popoverField, partlyCovered, point) = try launchOverlappingPopover()
    defer { tearDownSynthesizedReplacementField() }
    popoverField.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: popoverField))
    try penalizeOverlappingFixtureChannel()
    let bound = try requireTextInputAtPoint(app: app, x: popoverField.frame.midX, y: popoverField.frame.midY)
    let failures = currentXCTestFailureCount()

    let result = try typeTextReliably(
      app: app,
      target: TextEntryTarget(
        element: nil,
        refreshPoint: point,
        contentTranslation: .none,
        inputAtRefreshPoint: bound
      ),
      text: "popovervalue",
      delaySeconds: 0,
      repairMode: .replacement,
      xCTestUnavailable: true,
      synthesizer: SynthesisGoneAfterTheClear(),
      command: try runnerCommandFixture(#"{"command":"type","text":"popovervalue","simulatorFieldEdits":true}"#)
    )

    XCTAssertNil(result.failure)
    XCTAssertEqual(result.textEntryRoute, "xctest-element")
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
    XCTAssertEqual(popoverField.value as? String, "popovervalue")
    XCTAssertEqual(partlyCovered.value as? String, "background")
  }

  /// Clears through private synthesis, then answers the text post as unavailable.
  private struct SynthesisGoneAfterTheClear: TextEntrySynthesizing {
    func enterText(app: XCUIApplication, text: String, replacingExistingText: Bool) -> SynthesizedTextEntryAction {
      guard replacingExistingText else { return .fallback }
      return PrivateXCTestTextEntrySynthesizer().enterText(app: app, text: text, replacingExistingText: true)
    }
  }

  /// The overlapping-sheet fixture, with the shape its tests depend on checked first: the sheet
  /// input's center also lies in the input the sheet covers, which is the smaller of the two and
  /// which XCTest reports not hittable.
  @MainActor
  private func launchOverlappingSheet(extra: [String] = []) throws -> (foreground: XCUIElement, background: XCUIElement) {
    let (foreground, background) = launchOverlappingInputs(
      ["--agent-device-text-entry-overlapping-sheet"] + extra,
      top: "agent-device-overlap-foreground-input",
      under: "agent-device-overlap-background-input"
    )
    let sheetFrame = foreground.frame
    let coveredFrame = background.frame
    XCTAssertTrue(coveredFrame.contains(CGPoint(x: sheetFrame.midX, y: sheetFrame.midY)))
    XCTAssertLessThan(coveredFrame.width * coveredFrame.height, sheetFrame.width * sheetFrame.height)
    XCTAssertFalse(background.isHittable)
    return (foreground, background)
  }

  /// The overlapping-popover fixture, with the shape its tests depend on checked first: a point in
  /// both fields, the partly covered field the smaller, its center outside the popover's field, and
  /// the partly covered field hittable. The popover's field is hittable too, unless
  /// `coveredLateFocus` lays a label over it and makes it take focus late.
  @MainActor
  private func launchOverlappingPopover(
    coveredLateFocus: Bool = false
  ) throws -> (popoverField: XCUIElement, partlyCovered: XCUIElement, point: CGPoint) {
    let (popoverField, partlyCovered) = launchOverlappingInputs(
      ["--agent-device-text-entry-overlapping-popover"]
        + (coveredLateFocus ? ["--agent-device-text-entry-overlapping-popover-covered-late-focus"] : []),
      top: "agent-device-popover-input",
      under: "agent-device-popover-partly-covered-input"
    )
    let popoverFrame = popoverField.frame
    let coveredFrame = partlyCovered.frame
    let point = CGPoint(x: (popoverFrame.minX + coveredFrame.maxX) / 2, y: coveredFrame.midY)
    XCTAssertTrue(popoverFrame.contains(point))
    XCTAssertTrue(coveredFrame.contains(point))
    XCTAssertFalse(popoverFrame.contains(CGPoint(x: coveredFrame.midX, y: coveredFrame.midY)))
    XCTAssertLessThan(coveredFrame.width * coveredFrame.height, popoverFrame.width * popoverFrame.height)
    XCTAssertTrue(partlyCovered.isHittable)
    XCTAssertEqual(popoverField.isHittable, !coveredLateFocus)
    return (popoverField, partlyCovered, point)
  }

  @MainActor
  private func launchOverlappingInputs(_ arguments: [String], top: String, under: String) -> (top: XCUIElement, under: XCUIElement) {
    app.launchArguments = arguments
    app.launch()
    XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
    let topField = app.textFields[top]
    let underField = app.textFields[under]
    XCTAssertTrue(topField.waitForFixtureExistence(timeout: appExistenceTimeout))
    XCTAssertTrue(underField.exists)
    return (topField, underField)
  }

  /// Penalizes the XCTest channel for the running fixture, which routes a coordinate fill through
  /// synthesized focus and typing.
  @MainActor
  private func penalizeOverlappingFixtureChannel() throws {
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    penalizeSnapshotXCTestChannel(bundleId: nil, reason: "test")
  }

  @MainActor
  private func assertOverlappingSheetFill(foreground: XCUIElement, background: XCUIElement, delayMs: Int) throws {
    let failures = currentXCTestFailureCount()
    let response = try executeWitnessEntry(foreground, text: "sheetvalue", delayMs: delayMs)
    XCTAssertTrue(response.ok, "delayMs=\(delayMs): \(String(describing: response.error))")
    XCTAssertFalse(didRecordXCTestFailure(since: failures), "delayMs=\(delayMs)")
    XCTAssertEqual(foreground.value as? String, "sheetvalue", "delayMs=\(delayMs)")
    XCTAssertEqual(background.value as? String, "background", "delayMs=\(delayMs)")
  }

  @MainActor
  private func assertOverlappingPopoverFill(
    popoverField: XCUIElement,
    partlyCovered: XCUIElement,
    at point: CGPoint,
    context: String
  ) throws {
    let failures = currentXCTestFailureCount()
    let response = try executeWitnessEntry(popoverField, text: "popovervalue", at: point)
    XCTAssertTrue(response.ok, "\(context): \(String(describing: response.error))")
    XCTAssertFalse(didRecordXCTestFailure(since: failures), context)
    XCTAssertEqual(popoverField.value as? String, "popovervalue", context)
    XCTAssertEqual(partlyCovered.value as? String, "background", context)
  }

  @MainActor
  func launchTextEntryWitness(prefilled: Bool = false, extra: [String] = []) throws -> XCUIElement {
    app.launchArguments = ["--agent-device-text-entry-regression", "--agent-device-text-entry-witness"]
      + (prefilled ? ["--agent-device-text-entry-witness-prefill"] : []) + extra
    app.launch()
    XCTAssertTrue(app.waitForFixtureExistence(timeout: appExistenceTimeout))
    let field = extra.contains("--agent-device-text-entry-unnamed-input")
      ? app.textFields.firstMatch : app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    return field
  }

  @MainActor
  func executeWitnessEntry(
    _ field: XCUIElement,
    text: String,
    mode: String = "replace",
    delayMs: Int = 0,
    at point: CGPoint? = nil,
    prepared: Bool = false,
    fieldEdits: Bool = false
  ) throws -> Response {
    let aim = point ?? CGPoint(x: field.frame.midX, y: field.frame.midY)
    let command = try runnerCommandFixture(
      #"{"command":"type","text":"\#(text)","textEntryMode":"\#(mode)","x":\#(aim.x),"y":\#(aim.y),"delayMs":\#(delayMs),"simulatorFieldEdits":\#(fieldEdits)}"#
    )
    if prepared {
      return try executeOnMainPrepared(command: command, activeApp: app)
    }
    return try executeTypeCommand(activeApp: app, command: command)
  }

  @MainActor
  private func assertWitnessEntry(_ field: XCUIElement, text: String) throws -> (taps: Int, selections: Int, rejected: Int) {
    let response = try executeWitnessEntry(field, text: text)
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, text)
    return try textEntryWitnessCounts()
  }

  @MainActor
  func textEntryWitnessCounts() throws -> (taps: Int, selections: Int, rejected: Int) {
    let hint = app.staticTexts["agent-device-text-entry-value-reads"].label
    let counts = try hint.split(separator: " ").map { field in
      try XCTUnwrap(Int(try XCTUnwrap(field.split(separator: "=").last).description))
    }
    guard counts.count == 3 else {
      XCTFail("Missing app-owned text entry counters: \(hint)")
      return (0, 0, 0)
    }
    return (counts[0], counts[1], counts[2])
  }
#endif
}

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS) && targetEnvironment(simulator)
/// Sends the real contact, then returns only after a whole readiness window has passed, as a slow
/// contact on a loaded host does. The runner sends it the same message as a prepared touch.
private final class LateReturningSimulatorTouch: NSObject {
  let touch: RunnerSimulatorTouch

  init(_ touch: RunnerSimulatorTouch) {
    self.touch = touch
  }

  @objc(dispatchTapAtPoint:screenSize:continuesSeries:deadline:missedDeadline:touchDown:)
  func dispatchTap(
    at point: CGPoint,
    screenSize: CGSize,
    continuesSeries: Bool,
    deadline: Date?,
    missedDeadline: UnsafeMutablePointer<ObjCBool>,
    touchDown: UnsafeMutablePointer<ObjCBool>
  ) -> NSString? {
    let message = touch.dispatchTap(
      at: point, screenSize: screenSize, continuesSeries: continuesSeries, deadline: deadline,
      missedDeadline: missedDeadline, touchDown: touchDown
    )
    Thread.sleep(forTimeInterval: RunnerTests.TextEntryTiming.readinessTimeout)
    return message as NSString?
  }
}
#endif
