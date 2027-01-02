import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
  private static let otpFieldIdentity = TextEntryElementIdentity(
    identifier: "otp-input",
    elementType: "TextField",
    frame: CGRect(x: 40, y: 200, width: 290, height: 52)
  )

  private static func otpObservation(
    _ value: String,
    identity: TextEntryElementIdentity = otpFieldIdentity
  ) -> TextEntryObservation {
    TextEntryObservation(value: value, identity: identity, isFocused: false)
  }

  func testReplacementExactAndLiteralLossReadBack() {
    let cases: [(String, String, String, Bool)] = [
      ("", "123456", "123456", true),
      ("old", "123456", "123456", true),
      ("", "hello\n", "hello", true),
      ("", "123456", "12456", false),
      ("", "ada@example", "adxe", false),
      ("old", "123456", "old12345", false),
      ("0 of 6 digits", "123456", "0 of 6 digits", false),
      ("", "123456", "", false),
      ("$0.00", "5", "$0.05", false),
      ("", "hello ", "hello", false),
      ("", "", "residual", false),
    ]
    for (before, requested, after, verified) in cases {
      let result = Self.replacementTextEntryResult(
        requested: requested, baseline: Self.otpObservation(before), observed: Self.otpObservation(after)
      )
      XCTAssertEqual(result.verified, verified, "\(requested) -> \(after)")
      XCTAssertEqual(result.observedText, after)
      XCTAssertFalse(result.repaired)
      XCTAssertNil(result.unconfirmed)
    }
  }

  /// Typing over a selection has no clear in between, so old text that is left must never pass.
  func testReplacedSelectionIsJudgedAgainstTheOldText() {
    let cases: [(String, String, String, Bool?)] = [
      ("999", "+48123", "99948123", false),
      ("old", "birch", "oldbirch", false),
      ("old", "xy", "oldy", false),
      ("abc", "xy", "abxy", false),
      ("123", "abc", "123", false),
      ("--", "ab", "--ab", false),
      ("7", "7", "7", true),
      ("old", "birch", "birch", true),
      ("$0.00", "$12.34", "$12.34", true),
      ("12 34", "1234", "12 34", nil),
      ("(555) 010-0000", "5550100199", "(555) 010-0199", nil),
    ]
    for (before, requested, after, verified) in cases {
      let result = Self.replacementTextEntryResult(
        requested: requested, baseline: Self.otpObservation(before), observed: Self.otpObservation(after), replacesSelection: true
      )
      XCTAssertEqual(result.verified, verified, "\(before) + \(requested) -> \(after)")
      XCTAssertEqual(result.unconfirmed?.before, verified == nil ? before : nil)
    }
  }

  func testReplacementMismatchHintNamesAnOverlayOnlyForAnEmptyReadBack() {
    XCTAssertTrue(Self.replacementMismatchHint(observedText: "").contains("overlay"))
    XCTAssertFalse(Self.replacementMismatchHint(observedText: "ada").contains("overlay"))
    XCTAssertFalse(Self.replacementMismatchHint(observedText: nil).contains("overlay"))
    XCTAssertTrue(Self.replacementMismatchHint(observedText: "").contains("--delay-ms"))
  }

  func testMismatchHintNamesThePlaceholderTheFieldStillShows() throws {
    var shown = Self.otpObservation("")
    shown.placeholderText = "Full name"
    let started = Date()
    var confirmation = ReplacementTextEntryConfirmation(requested: "ada", baseline: shown, startedAt: started)
    XCTAssertNil(confirmation.observe(shown, at: started))
    let result = try XCTUnwrap(confirmation.observe(shown, at: started.addingTimeInterval(60)))
    XCTAssertEqual(result.verified, false)
    let hint = Self.replacementMismatchHint(observedText: result.observedText, placeholderText: result.placeholderText)
    XCTAssertTrue(hint.contains("placeholder \"Full name\""), hint)
    XCTAssertFalse(hint.contains("overlay"), hint)
    XCTAssertTrue(hint.contains("--delay-ms"), hint)
    let response = Self.textEntryMismatchResponse(textEntryMode: .replacement, textResult: result)
    XCTAssertNil(response.error?.actual)
    XCTAssertEqual(response.error?.hint, hint)
  }

  func testReplacementMismatchPublishesActualOnlyForReadableUnambiguousFields() {
    let truncated = Self.textEntryMismatchResponse(
      textEntryMode: .replacement,
      textResult: TextEntryResult(verified: false, repaired: false, expectedText: "1234567", observedText: "12345")
    )
    XCTAssertEqual(truncated.error?.code, "TEXT_ENTRY_MISMATCH")
    XCTAssertEqual(truncated.error?.actual, "12345")

    let empty = Self.textEntryMismatchResponse(
      textEntryMode: .replacement,
      textResult: TextEntryResult(verified: false, repaired: false, expectedText: "ada", observedText: "")
    )
    XCTAssertEqual(empty.error?.actual, "")

    let unreadable = Self.textEntryMismatchResponse(
      textEntryMode: .replacement,
      textResult: TextEntryResult(verified: false, repaired: false, expectedText: "ada", observedText: nil)
    )
    XCTAssertNil(unreadable.error?.actual)

    let nonReplacement = Self.textEntryMismatchResponse(
      textEntryMode: .append,
      textResult: TextEntryResult(verified: false, repaired: false, expectedText: "1234567", observedText: "12345")
    )
    XCTAssertNil(nonReplacement.error?.actual)
    XCTAssertNil(nonReplacement.error?.hint)
  }

  func testReplacementReadsThePlaceholderStringAsTextOnlyAfterAnEmptyBaselineWithoutIt() {
    let shown = "(555) 123-4567"
    func placeholder() -> TextEntryObservation {
      var observation = Self.otpObservation("")
      observation.placeholderText = shown
      return observation
    }
    XCTAssertEqual(placeholder().resolvingPlaceholder(after: Self.otpObservation("")).value, shown)
    // A field that reports its placeholder while empty proves nothing by showing it again.
    XCTAssertEqual(placeholder().resolvingPlaceholder(after: placeholder()).value, "")
    XCTAssertEqual(placeholder().resolvingPlaceholder(after: Self.otpObservation("old")).value, "")
    XCTAssertEqual(placeholder().resolvingPlaceholder(after: nil).value, "")
  }

  func testClearBindsThePlaceholderStringLeftBehindToTheClearedFieldOnly() {
    func observation(
      _ placeholder: String?, _ identifier: String?, y: CGFloat = 0, isFocused: Bool = true
    ) -> TextEntryObservation {
      let identity = TextEntryElementIdentity(
        identifier: identifier, elementType: "TextField", frame: CGRect(x: 0, y: y, width: 200, height: 44)
      )
      return TextEntryObservation(value: "", identity: identity, isFocused: isFocused, placeholderText: placeholder)
    }
    let before = observation("Full name", "name")
    let same = Self.unprovenPlaceholderClear(before: before, after: before)
    XCTAssertNil(same?.verified)
    XCTAssertEqual(same?.unconfirmed?.target, before.identity)

    // The field that took its place, or no read at all, says nothing about the cleared one.
    let unidentified = observation("Full name", nil)
    let cases: [(TextEntryObservation, TextEntryObservation?)] = [
      (before, observation("Email", "email")), (before, observation(nil, "email")), (before, nil),
      (unidentified, observation("Email", nil, y: 60)),
      (unidentified, observation("Full name", nil, y: 60, isFocused: false)),
    ]
    for (before, after) in cases {
      let result = Self.unprovenPlaceholderClear(before: before, after: after)
      XCTAssertNotNil(result)
      XCTAssertNil(result?.verified)
      XCTAssertNil(result?.unconfirmed)
      XCTAssertNil(result?.observedText)
    }
    // The keyboard moved an unidentified field that still shows the same string.
    let moved = observation("Full name", nil, y: 60)
    let movedResult = Self.unprovenPlaceholderClear(before: unidentified, after: moved)
    XCTAssertNil(movedResult?.verified)
    XCTAssertEqual(movedResult?.unconfirmed?.target, moved.identity)

    XCTAssertNil(Self.unprovenPlaceholderClear(before: before, after: observation(nil, "name")))
    XCTAssertNil(Self.unprovenPlaceholderClear(before: observation(nil, "name"), after: before))
  }

  func testReplacementDisclosesNonLiteralValuesWithoutInferringCorrectness() {
    let cases: [(String, String, String)] = [
      ("", "000629177", "00 062 91 77"),
      ("", "000629177", "00 062 91 7"),
      ("", "000629177", "00 026 91 77"),
      ("", "5551234567", "(555) 123-4567"),
      ("12", "5551234567", "(555) 123-4567"),
      ("12", "5678", "12 567 8"),
      ("$0.00", "1000", "$10.00"),
      ("", "10.50", "1,050"),
      ("0 of 6 digits", "123456", "6 of 6 digits"),
      ("0 of 6 digits", "6", "1 of 6 digits"),
      ("", "6", "66"),
      ("", "123456", "old123456"),
    ]
    for (before, requested, after) in cases {
      let result = Self.replacementTextEntryResult(
        requested: requested, baseline: Self.otpObservation(before), observed: Self.otpObservation(after)
      )
      XCTAssertNil(result.verified, "\(requested) -> \(after)")
      XCTAssertFalse(result.repaired)
      XCTAssertNil(result.failure)
      XCTAssertEqual(result.unconfirmed, TextEntryUnconfirmedEvidence(
        requested: requested, before: before, after: after, target: Self.otpFieldIdentity
      ))
    }
  }

  func testReplacementEvidenceRequiresTheSameReadableTarget() {
    let otherField = TextEntryElementIdentity(identifier: "name-input", elementType: "TextField", frame: Self.otpFieldIdentity.frame)
    let differentTarget = Self.replacementTextEntryResult(
      requested: "123456", baseline: Self.otpObservation("0 of 6 digits"),
      observed: Self.otpObservation("6 of 6 digits", identity: otherField)
    )
    XCTAssertEqual(differentTarget.verified, false)
    XCTAssertNil(differentTarget.unconfirmed)
    let unreadableBefore = Self.replacementTextEntryResult(requested: "123456", baseline: nil, observed: Self.otpObservation("6 of 6 digits"))
    XCTAssertEqual(unreadableBefore.verified, false)
    XCTAssertNil(unreadableBefore.unconfirmed)
    let unreadableAfter = Self.replacementTextEntryResult(requested: "123456", baseline: Self.otpObservation(""), observed: nil)
    XCTAssertNil(unreadableAfter.verified)
    XCTAssertNil(unreadableAfter.unconfirmed)
  }

  func testReplacementSlowFirstReadGetsOneStabilityWindow() throws {
    let startedAt = Date(timeIntervalSinceReferenceDate: 100)
    let otherField = TextEntryElementIdentity(identifier: "other-input", elementType: "TextField", frame: Self.otpFieldIdentity.frame)
    let cases: [(String, TextEntryObservation, Bool?, String?)] = [
      ("123456", Self.otpObservation("123456"), true, nil),
      ("123456", Self.otpObservation("12 34 56"), nil, "12 34 56"),
      ("123456", Self.otpObservation("12345"), false, nil),
      ("123456", Self.otpObservation("123456", identity: otherField), false, nil),
      ("hello\n", Self.otpObservation(""), nil, nil),
      ("hello\n", Self.otpObservation("hllo"), nil, nil),
    ]
    for (requested, observed, verified, unconfirmedAfter) in cases {
      var confirmation = ReplacementTextEntryConfirmation(requested: requested, baseline: Self.otpObservation(""), startedAt: startedAt)
      XCTAssertNil(confirmation.observe(observed, at: startedAt.addingTimeInterval(1.1)))
      XCTAssertNil(confirmation.observe(observed, at: startedAt.addingTimeInterval(1.15)))
      let result = try XCTUnwrap(confirmation.observe(observed, at: startedAt.addingTimeInterval(1.31)))
      XCTAssertEqual(result.verified, verified)
      XCTAssertNil(result.failure)
      XCTAssertEqual(result.unconfirmed?.after, unconfirmedAfter)
      XCTAssertFalse(result.repaired)
    }
  }

  func testReplacementSlowFirstReadDoesNotExtendForLaterChanges() throws {
    let startedAt = Date(timeIntervalSinceReferenceDate: 100)
    for after in ["123456", "12 34 56"] {
      var confirmation = ReplacementTextEntryConfirmation(requested: "123456", baseline: Self.otpObservation(""), startedAt: startedAt)
      XCTAssertNil(confirmation.observe(Self.otpObservation("123"), at: startedAt.addingTimeInterval(1.1)))
      let result = try XCTUnwrap(confirmation.observe(Self.otpObservation(after), at: startedAt.addingTimeInterval(1.31)))
      XCTAssertNil(result.verified)
      XCTAssertEqual(result.failure, .commitNotObserved)
      XCTAssertNil(result.unconfirmed)
      XCTAssertFalse(result.repaired)
    }
  }

  func testReplacementReadBackWaitsForSettlingBeforeDeadline() throws {
    let startedAt = Date(timeIntervalSinceReferenceDate: 100)
    for after in ["123456", "12 34 56"] {
      var confirmation = ReplacementTextEntryConfirmation(requested: "123456", baseline: Self.otpObservation(""), startedAt: startedAt)
      let observed = Self.otpObservation(after)
      XCTAssertNil(confirmation.observe(observed, at: startedAt.addingTimeInterval(0.1)))
      let result = try XCTUnwrap(confirmation.observe(observed, at: startedAt.addingTimeInterval(0.31)))
      XCTAssertEqual(result.verified, after == "123456" ? true : nil)
      XCTAssertEqual(result.unconfirmed?.after, after == "123456" ? nil : after)
      XCTAssertNil(result.failure)
    }
  }

  func testReplacementUnchangedValueWaitsForTheDeadline() throws {
    let startedAt = Date(timeIntervalSinceReferenceDate: 100)
    let observed = Self.otpObservation("")
    var confirmation = ReplacementTextEntryConfirmation(requested: "123456", baseline: observed, startedAt: startedAt)
    XCTAssertNil(confirmation.observe(observed, at: startedAt.addingTimeInterval(0.1)))
    XCTAssertNil(confirmation.observe(observed, at: startedAt.addingTimeInterval(0.31)))
    let result = try XCTUnwrap(confirmation.observe(observed, at: startedAt.addingTimeInterval(1.1)))
    XCTAssertEqual(result.verified, false)
    XCTAssertNil(result.failure)
    XCTAssertFalse(result.repaired)
  }

  func testReplacementMismatchWaitsForCorrectTextOrDeadline() throws {
    let startedAt = Date(timeIntervalSinceReferenceDate: 100)
    let unidentified = TextEntryElementIdentity(
      identifier: nil, elementType: "TextField", frame: Self.otpFieldIdentity.frame
    )
    let shifted = TextEntryElementIdentity(
      identifier: nil, elementType: "TextField", frame: unidentified.frame.offsetBy(dx: 0, dy: 60)
    )
    let cases: [(String, TextEntryObservation, TextEntryObservation)] = [
      ("partial value", Self.otpObservation(""), Self.otpObservation("123")),
      (
        "empty moved field",
        TextEntryObservation(value: "", identity: unidentified, isFocused: true),
        TextEntryObservation(value: "", identity: shifted, isFocused: true)
      ),
    ]
    for (name, baseline, mismatch) in cases {
      var confirmation = ReplacementTextEntryConfirmation(requested: "123456", baseline: baseline, startedAt: startedAt)
      XCTAssertNil(confirmation.observe(mismatch, at: startedAt.addingTimeInterval(0.1)), name)
      XCTAssertNil(confirmation.observe(mismatch, at: startedAt.addingTimeInterval(0.31)), name)
      let correct = TextEntryObservation(value: "123456", identity: mismatch.identity, isFocused: mismatch.isFocused)
      XCTAssertNil(confirmation.observe(correct, at: startedAt.addingTimeInterval(0.5)), name)
      let success = try XCTUnwrap(confirmation.observe(correct, at: startedAt.addingTimeInterval(0.71)), name)
      XCTAssertEqual(success.verified, true, name)
      XCTAssertNil(success.failure, name)
      XCTAssertFalse(success.repaired, name)

      var persistent = ReplacementTextEntryConfirmation(requested: "123456", baseline: baseline, startedAt: startedAt)
      XCTAssertNil(persistent.observe(mismatch, at: startedAt.addingTimeInterval(0.1)), name)
      XCTAssertNil(persistent.observe(mismatch, at: startedAt.addingTimeInterval(0.31)), name)
      let failure = try XCTUnwrap(persistent.observe(mismatch, at: startedAt.addingTimeInterval(1.1)), name)
      XCTAssertEqual(failure.verified, false, name)
      XCTAssertEqual(failure.observedText, mismatch.value, name)
      XCTAssertNil(failure.failure, name)
      XCTAssertFalse(failure.repaired, name)
    }
  }

  func testReplacementSubmitDoesNotTreatMultilineContentAsASubmitKey() {
    for after in ["", "hllo", "submitted"] {
      let submitted = Self.replacementTextEntryResult(
        requested: "hello\n", baseline: Self.otpObservation(""), observed: Self.otpObservation(after)
      )
      XCTAssertNil(submitted.verified)
      XCTAssertNil(submitted.unconfirmed)
      XCTAssertNil(submitted.failure)
      XCTAssertFalse(submitted.repaired)
    }
    let textView = TextEntryElementIdentity(identifier: "message", elementType: elementTypeName(.textView), frame: Self.otpFieldIdentity.frame)
    for (after, expected) in [("hello", false), ("hello\n", true)] {
      let result = Self.replacementTextEntryResult(
        requested: "hello\n", baseline: Self.otpObservation("", identity: textView),
        observed: Self.otpObservation(after, identity: textView)
      )
      XCTAssertEqual(result.verified, expected)
      XCTAssertNil(result.unconfirmed)
    }
  }

  func testElementWithoutIdentifierIsTheSameOnlyAtTheSameTypeAndFrame() {
    let frame = CGRect(x: 0, y: 0, width: 100, height: 40)
    let field = TextEntryElementIdentity(identifier: nil, elementType: "TextField", frame: frame)

    XCTAssertTrue(field.isSameElement(as: TextEntryElementIdentity(identifier: nil, elementType: "TextField", frame: frame)))
    XCTAssertFalse(field.isSameElement(as: TextEntryElementIdentity(identifier: nil, elementType: "TextView", frame: frame)))
    XCTAssertFalse(field.isSameElement(as: TextEntryElementIdentity(identifier: nil, elementType: "TextField", frame: frame.offsetBy(dx: 0, dy: 60))))
    XCTAssertFalse(field.isSameElement(as: TextEntryElementIdentity(identifier: "otp-input", elementType: "TextField", frame: frame)))
  }

  func testReplacementIntoAnUnidentifiedFieldThatMovedVerifiesOnlyAnExactReadBackWhileFocused() {
    // A bottom search bar measured on an iPhone Air simulator, iOS 26.5: focused and docked before
    // typing, then raised above the keyboard and widened once the text arrived.
    let docked = TextEntryElementIdentity(
      identifier: nil, elementType: "SearchField", frame: CGRect(x: 88, y: 836, width: 244, height: 48)
    )
    let raised = TextEntryElementIdentity(
      identifier: nil, elementType: "SearchField", frame: CGRect(x: 8, y: 548, width: 348, height: 48)
    )
    let focusedBaseline = TextEntryObservation(value: "", identity: docked, isFocused: true)
    let unfocusedBaseline = TextEntryObservation(value: "", identity: docked, isFocused: false)
    let focusedExact = TextEntryObservation(value: "qxzqxzqxz", identity: raised, isFocused: true)
    let cases: [(String, TextEntryObservation, TextEntryObservation, Bool)] = [
      ("exact, focused", focusedBaseline, focusedExact, true),
      ("partial, focused", focusedBaseline, TextEntryObservation(value: "qxzqxz", identity: raised, isFocused: true), false),
      ("exact, focus lost", focusedBaseline, TextEntryObservation(value: "qxzqxzqxz", identity: raised, isFocused: false), false),
      ("exact, unfocused before typing", unfocusedBaseline, focusedExact, false),
      (
        "exact, another type",
        focusedBaseline,
        TextEntryObservation(
          value: "qxzqxzqxz",
          identity: TextEntryElementIdentity(identifier: nil, elementType: "TextField", frame: raised.frame),
          isFocused: true
        ),
        false
      ),
      (
        "exact, identified",
        focusedBaseline,
        TextEntryObservation(
          value: "qxzqxzqxz",
          identity: TextEntryElementIdentity(identifier: "search", elementType: "SearchField", frame: raised.frame),
          isFocused: true
        ),
        false
      ),
    ]
    for (name, baseline, observed, expected) in cases {
      let result = Self.replacementTextEntryResult(requested: "qxzqxzqxz", baseline: baseline, observed: observed)
      XCTAssertEqual(result.verified, expected, name)
      XCTAssertNil(result.unconfirmed, name)
    }
  }

  func testVerificationTargetEncodesMissingIdentityAsExplicitNulls() throws {
    let payload = TextEntryVerificationTargetPayload(
      resourceId: nil,
      className: "TextField",
      packageName: nil,
      rect: SnapshotRect(x: 1, y: 2, width: 3, height: 4)
    )
    let json = try XCTUnwrap(
      JSONSerialization.jsonObject(with: JSONEncoder().encode(payload)) as? [String: Any]
    )

    XCTAssertTrue(json["resourceId"] is NSNull)
    XCTAssertTrue(json["packageName"] is NSNull)
    XCTAssertEqual(json["className"] as? String, "TextField")
    XCTAssertEqual(json["rect"] as? [String: Double], ["x": 1, "y": 2, "width": 3, "height": 4])
  }

#if os(iOS)
  @MainActor
  func testFillWithAppWriteBackFailsWithoutRetyping() throws {
    app.launchArguments = [
      "--agent-device-text-entry-regression", "--agent-device-text-entry-app-owned-value",
      "--agent-device-text-entry-acknowledge-window", "10",
    ]
    app.launch()
    addTeardownBlock { [self] in
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let frame = field.frame
    let text = "ada@example"
    let command = try JSONDecoder().decode(Command.self, from: JSONSerialization.data(withJSONObject: [
      "command": "type", "textEntryMode": "replace", "text": text,
      "x": frame.midX, "y": frame.midY, "appBundleId": "com.callstack.agentdevice.runner",
    ]))
    let failures = currentXCTestFailureCount()
    let response = try executeTypeCommand(activeApp: app, command: command)
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, "TEXT_ENTRY_MISMATCH")
    XCTAssertEqual(response.error?.message, "text entry read-back did not match the requested text")
    XCTAssertEqual(response.error?.actual, "a")
    XCTAssertEqual(field.value as? String, "a")
    let counters = app.staticTexts["agent-device-text-entry-write-backs"].label.split(separator: " ")
    XCTAssertTrue(counters.contains("total-edits=11"))
    XCTAssertTrue(counters.contains("write-backs=10"))
  }

  @MainActor
  func testFillIntoTemplateCurrencyFieldReportsUnconfirmedWithoutRetyping() throws {
    let field = try assertFillIntoNormalizingFieldIsUnconfirmed(
      fixtureFlag: "--agent-device-text-entry-currency-value",
      commandId: "fill-currency",
      text: "1000",
      expectedBefore: "$0.00",
      expectedAfter: "$10.00"
    )
    XCTAssertEqual(field.value as? String, "$10.00")
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-events"].label, "4")
  }

  @MainActor
  func testFillThatClearsOnSubmitIsUnverifiedAndSubmitsOnce() throws {
    app.launchArguments = ["--agent-device-text-entry-regression", "--agent-device-text-entry-submit-clears"]
    app.launch()
    addTeardownBlock { [self] in
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let field = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    let frame = field.frame
    let command = try JSONDecoder().decode(Command.self, from: JSONSerialization.data(withJSONObject: [
      "command": "type", "textEntryMode": "replace", "text": "hello\n",
      "x": frame.midX, "y": frame.midY, "appBundleId": "com.callstack.agentdevice.runner",
    ]))
#if targetEnvironment(simulator)
    textEntryKeyboardSettleReadForTesting = {
      XCTFail("A trailing submit must skip keyboard recovery")
      return nil
    }
    defer { textEntryKeyboardSettleReadForTesting = nil }
#endif
    let failures = currentXCTestFailureCount()
    let response = try executeTypeCommand(activeApp: app, command: command)
    XCTAssertFalse(didRecordXCTestFailure(since: failures))
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(response.data?.message, "typed")
    XCTAssertNil(response.data?.verification)
    XCTAssertEqual(field.value as? String, "")
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-events"].label, "1")
  }

  /// An OTP field that announces "6 of 6 digits" instead of the digits it holds. Every digit
  /// arrives, so the fill succeeds with evidence instead of failing on a summary it compared
  /// against the code, and the code is typed once rather than retyped by a repair.
  @MainActor
  func testFillIntoDigitCountFieldReportsUnconfirmedEvidence() throws {
    try assertDigitCountFillIsUnconfirmed(code: "123456", summary: "6 of 6 digits")
  }

  /// A single digit the "0 of 6 digits" baseline already contains is not an echo of the summary,
  /// so it is typed once instead of retyped into "66".
  @MainActor
  func testSingleDigitFillIntoDigitCountFieldIsTypedOnce() throws {
    try assertDigitCountFillIsUnconfirmed(code: "6", summary: "1 of 6 digits")
  }

  @MainActor
  func testFillIntoDigitGroupingFieldReportsUnconfirmedEvidenceAndDoesNotRepair() throws {
    let textField = try assertFillIntoNormalizingFieldIsUnconfirmed(
      fixtureFlag: "--agent-device-text-entry-digit-grouping-value",
      commandId: "fill-digit-grouping",
      text: "000629177",
      expectedBefore: "",
      expectedAfter: "00 062 91 77"
    )
    // The field is left holding the digits the request carried, grouped: neither cleared out nor
    // doubled by a retype.
    let deadline = Date().addingTimeInterval(appExistenceTimeout)
    var observed: String?
    while Date() < deadline {
      observed = textField.value as? String
      if observed == "00 062 91 77" { break }
      Thread.sleep(forTimeInterval: 0.25)
    }
    XCTAssertEqual(observed, "00 062 91 77")
  }

  /// Fills the digit-count fixture field with `code` and asserts unconfirmed evidence and one entry.
  @MainActor
  private func assertDigitCountFillIsUnconfirmed(code: String, summary: String) throws {
    try assertFillIntoNormalizingFieldIsUnconfirmed(
      fixtureFlag: "--agent-device-text-entry-digit-count-value",
      commandId: "fill-digit-count",
      text: code,
      expectedBefore: "0 of 6 digits",
      expectedAfter: summary
    )
    // The slots an OTP screen renders next to its input carry the digits the field really holds.
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-digit-slots"].label, code)
  }

  /// Launches the `--agent-device-text-entry-regression` field chosen by `fixtureFlag`, fills
  /// `text` through the daemon's `type`/replace command addressed at the field's center, and
  /// asserts the fill succeeded once with target-bound unconfirmed evidence carrying
  /// `expectedBefore`/`expectedAfter`. The field is returned for the caller's own after-entry
  /// oracle, which is the only thing that differs between the normalizing fixtures: a digit-count
  /// field's own value is a summary, a grouping field's is the formatted text.
  @MainActor
  @discardableResult
  private func assertFillIntoNormalizingFieldIsUnconfirmed(
    fixtureFlag: String,
    commandId: String,
    text: String,
    expectedBefore: String,
    expectedAfter: String
  ) throws -> XCUIElement {
    app.launchArguments = ["--agent-device-text-entry-regression", fixtureFlag]
    app.launch()
    addTeardownBlock { [self] in
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let textField = app.textFields["agent-device-hardware-keyboard-input"]
    XCTAssertTrue(textField.waitForFixtureExistence(timeout: appExistenceTimeout))
    let frame = textField.frame
    let command = try JSONDecoder().decode(
      Command.self,
      from: JSONSerialization.data(withJSONObject: [
        "command": "type",
        "commandId": commandId,
        "text": text,
        "textEntryMode": "replace",
        "x": frame.midX,
        "y": frame.midY,
        "appBundleId": "com.callstack.agentdevice.runner",
      ])
    )

    let failuresBeforeType = currentXCTestFailureCount()
    let response = try executeTypeCommand(activeApp: app, command: command)

    XCTAssertFalse(didRecordXCTestFailure(since: failuresBeforeType))
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(response.data?.message, "typed")
    XCTAssertEqual(response.data?.verification, "unconfirmed")
    XCTAssertEqual(response.data?.requested, text)
    XCTAssertEqual(response.data?.before, expectedBefore)
    XCTAssertEqual(response.data?.after, expectedAfter)
    XCTAssertEqual(response.data?.target?.resourceId, "agent-device-hardware-keyboard-input")
    XCTAssertEqual(response.data?.target?.className, "TextField")
    XCTAssertEqual(response.data?.target?.packageName, "com.callstack.agentdevice.runner")
    return textField
  }
#endif
#endif
}
