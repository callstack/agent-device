import XCTest

extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
  func testAccessibilityValueFillKeepsKeystrokesForRequestsThatNeedThem() {
    XCTAssertTrue(Self.fillRequestUsesAccessibilityValue(mode: .replacement, text: "tart", delaySeconds: 0))
    XCTAssertTrue(Self.fillRequestUsesAccessibilityValue(mode: .replacement, text: "", delaySeconds: 0))
    XCTAssertFalse(Self.fillRequestUsesAccessibilityValue(mode: .replacement, text: "tart", delaySeconds: 0.08))
    XCTAssertFalse(Self.fillRequestUsesAccessibilityValue(mode: .replacement, text: "tart\n", delaySeconds: 0))
    XCTAssertFalse(Self.fillRequestUsesAccessibilityValue(mode: .replacement, text: "line\rnext", delaySeconds: 0))
    XCTAssertFalse(Self.fillRequestUsesAccessibilityValue(mode: .append, text: "tart", delaySeconds: 0))
    XCTAssertFalse(Self.fillRequestUsesAccessibilityValue(mode: .none, text: "tart", delaySeconds: 0))
  }

  func testAccessibilityValueFillAcceptsOnlyReadableTextInputs() {
    XCTAssertTrue(Self.inputAcceptsAccessibilityValue(elementType: .textField, valueRead: .text("")))
    XCTAssertTrue(Self.inputAcceptsAccessibilityValue(elementType: .searchField, valueRead: .text("kit")))
    XCTAssertTrue(Self.inputAcceptsAccessibilityValue(elementType: .textView, valueRead: .text("note")))
    XCTAssertFalse(Self.inputAcceptsAccessibilityValue(elementType: .secureTextField, valueRead: .unreadable))
    XCTAssertFalse(Self.inputAcceptsAccessibilityValue(elementType: .textField, valueRead: .unreadable))
    XCTAssertFalse(Self.inputAcceptsAccessibilityValue(elementType: .textField, valueRead: .unavailable))
    XCTAssertFalse(Self.inputAcceptsAccessibilityValue(elementType: .button, valueRead: .text("")))
  }

#if os(iOS) && targetEnvironment(simulator)
  func testAccessibilityValueFillRefusesABrokenRuntimeInsteadOfTyping() {
    let refusal = Self.accessibilityRuntimeRefusal(reason: "the focused input could not be read")
    XCTAssertTrue(refusal.message.contains("the focused input could not be read"), refusal.message)
    XCTAssertEqual(refusal.hint, Self.simulatorRuntimeRefusalHint)
  }

  func testAccessibilityValueFillSetRaisedLeavesTheFieldForInspection() {
    let result = Self.accessibilitySetRaisedResult(requested: "tart")
    XCTAssertEqual(result.failure, .commitNotObserved)
    XCTAssertNil(result.verified)
    XCTAssertEqual(result.expectedText, "tart")
    XCTAssertEqual(result.textEntryRoute, "accessibility-value")
  }
#endif

  func testAccessibilityValueFillReadLostAnswersLikeTheKeystrokeRoute() {
    let gone = Self.accessibilityReadLostResult(requested: "123456", inputIsGone: true, isBound: true)
    XCTAssertNil(gone.verified)
    XCTAssertNil(gone.failure)
    XCTAssertEqual(gone.expectedText, "123456")
    let stillThere = Self.accessibilityReadLostResult(requested: "123456", inputIsGone: false, isBound: true)
    XCTAssertNil(stillThere.verified)
    XCTAssertEqual(stillThere.failure, .commitNotObserved)
    let unbound = Self.accessibilityReadLostResult(requested: "123456", inputIsGone: false, isBound: false)
    XCTAssertNil(unbound.verified)
    XCTAssertNil(unbound.failure)
  }

  func testAccessibilityValueFillReportsSnapshotSpaceFrames() {
    let screen = CGRect(x: 120, y: 220, width: 300, height: 44)
    let snapshot = CGRect(x: 20, y: 120, width: 300, height: 44)
    XCTAssertEqual(
      Self.snapshotFrame(
        ofScreenFrame: screen, contentTranslation: .known(CGSize(width: 100, height: 100)), resolvedSnapshotFrame: snapshot
      ),
      snapshot
    )
    XCTAssertEqual(
      Self.snapshotFrame(ofScreenFrame: screen, contentTranslation: .none, resolvedSnapshotFrame: snapshot), screen
    )
    XCTAssertEqual(
      Self.snapshotFrame(ofScreenFrame: screen, contentTranslation: .unknown, resolvedSnapshotFrame: snapshot), snapshot
    )
  }

  func testAccessibilityValueFillBindsTheFirstResponderToTheFocusedInput() {
    let frame = CGRect(x: 16, y: 120, width: 300, height: 44)
    XCTAssertTrue(Self.accessibilityInputMatches(
      readIdentifier: "catalog-search", readFrame: frame, identifier: "catalog-search", frameOnScreen: frame
    ))
    XCTAssertTrue(Self.accessibilityInputMatches(
      readIdentifier: "catalog-search", readFrame: .zero, identifier: "catalog-search", frameOnScreen: nil
    ))
    XCTAssertFalse(Self.accessibilityInputMatches(
      readIdentifier: "field-name", readFrame: frame.offsetBy(dx: 0, dy: 60), identifier: "field-name", frameOnScreen: frame
    ))
    XCTAssertFalse(Self.accessibilityInputMatches(
      readIdentifier: "field-email", readFrame: frame, identifier: "field-name", frameOnScreen: frame
    ))
    XCTAssertFalse(Self.accessibilityInputMatches(
      readIdentifier: "", readFrame: frame, identifier: "field-name", frameOnScreen: frame
    ))
    XCTAssertTrue(Self.accessibilityInputMatches(
      readIdentifier: "", readFrame: frame.offsetBy(dx: 0.5, dy: 0), identifier: "", frameOnScreen: frame
    ))
    XCTAssertFalse(Self.accessibilityInputMatches(
      readIdentifier: "", readFrame: frame.offsetBy(dx: 0, dy: 60), identifier: "", frameOnScreen: frame
    ))
    XCTAssertFalse(Self.accessibilityInputMatches(
      readIdentifier: "", readFrame: frame, identifier: "", frameOnScreen: nil
    ))
    XCTAssertFalse(Self.accessibilityInputMatches(
      readIdentifier: "", readFrame: .zero, identifier: "", frameOnScreen: .zero
    ))
  }
#endif
}
