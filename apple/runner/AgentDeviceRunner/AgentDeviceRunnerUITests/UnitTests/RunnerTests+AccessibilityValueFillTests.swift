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

  func testAccessibilityValueFillAnswersUnverifiedWhenTheInputIsGoneAfterDelivery() {
    let gone = Self.accessibilityReadLostResult(requested: "123456", inputIsGone: true)
    XCTAssertNil(gone.verified)
    XCTAssertNil(gone.failure)
    XCTAssertEqual(gone.expectedText, "123456")
    let unreadable = Self.accessibilityReadLostResult(requested: "123456", inputIsGone: false)
    XCTAssertNil(unreadable.verified)
    XCTAssertEqual(unreadable.failure, .commitNotObserved)
  }

  func testAccessibilityValueFillBindsTheFirstResponderToTheFocusedInput() {
    let frame = CGRect(x: 16, y: 120, width: 300, height: 44)
    XCTAssertTrue(Self.accessibilityInputMatches(
      readIdentifier: "catalog-search", readFrame: .zero, identifier: "catalog-search", frameOnScreen: frame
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
