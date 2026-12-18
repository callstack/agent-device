import XCTest

// XCTest key events can temporarily minimize the iOS 27 simulator keyboard. Wait for
// the layout to recover after successful typing without sending another key (#5658).
extension RunnerTests {
  enum TextEntryKeyboardSettleTiming {
    static let timeout: TimeInterval = 2.0
    static let pollInterval: TimeInterval = 0.05
  }

  enum TextEntryKeyboardSettleOutcome: Equatable {
    case settled
    case expired
  }

  static func textEntryKeyboardSettleStep(
    frame: CGRect?,
    previousFrame: CGRect?,
    baseline: CGRect?,
    screenHeight: CGFloat?,
    elapsed: TimeInterval,
    keyboardUpAtFocus: Bool = false,
    timeout: TimeInterval = TextEntryKeyboardSettleTiming.timeout
  ) -> TextEntryKeyboardSettleOutcome? {
    if let frame {
      if frame.minY >= (screenHeight ?? .infinity) {
        return elapsed >= timeout ? .expired : nil
      }
      if frame == baseline || frame == previousFrame {
        return .settled
      }
      return elapsed >= timeout ? .expired : nil
    }
    if baseline == nil && !keyboardUpAtFocus { return .settled }
    return elapsed >= timeout ? .expired : nil
  }

  func runTextEntryKeyboardSettle(
    observe: () -> CGRect?,
    baseline: CGRect?,
    keyboardUpAtFocus: Bool = false,
    portraitSize: CGSize?,
    interfaceOrientation: Int,
    sleep: (TimeInterval) -> Void,
    now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
  ) -> TextEntryKeyboardSettleOutcome {
    let screenHeight = portraitSize.flatMap {
      Self.soleScreenReferenceFrame(portraitSize: $0, interfaceOrientation: interfaceOrientation)?.height
    }
    let startedAt = now()
    var keyboardObserved = keyboardUpAtFocus
    var previousFrame: CGRect?
    while true {
      let frame = observe()
      let elapsed = now() - startedAt
      if let outcome = Self.textEntryKeyboardSettleStep(
        frame: frame,
        previousFrame: previousFrame,
        baseline: baseline,
        screenHeight: screenHeight,
        elapsed: elapsed,
        keyboardUpAtFocus: keyboardObserved
      ) {
        return outcome
      }
      keyboardObserved = true
      previousFrame = frame
      sleep(min(TextEntryKeyboardSettleTiming.pollInterval, TextEntryKeyboardSettleTiming.timeout - elapsed))
    }
  }

  // A trailing Return can intentionally dismiss the keyboard.
  static func textEntryKeyboardSettleApplies(repairMode: TextTypingRepairMode, text: String) -> Bool {
    if let last = text.last, last == "\n" || last == "\r" || last == "\r\n" { return false }
    return !text.isEmpty || repairMode == .replacement
  }

#if os(iOS) && targetEnvironment(simulator)
  func textEntryKeyboardFrame(app: XCUIApplication) -> CGRect? {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
    if let injected = textEntryKeyboardSettleReadForTesting { return injected() }
#endif
    return visibleKeyboardFrame(app: app)
  }

  @MainActor
  func settleTextEntryKeyboard(
    app: XCUIApplication,
    baseline: CGRect?,
    keyboardUpAtFocus: Bool,
    commandId: String?
  ) {
    let outcome = runTextEntryKeyboardSettle(
      observe: { self.textEntryKeyboardFrame(app: app) },
      baseline: baseline,
      keyboardUpAtFocus: keyboardUpAtFocus,
      portraitSize: soleDisplayPortraitSize(),
      interfaceOrientation: capturedInterfaceOrientation(app: app),
      sleep: { sleepFor($0) }
    )
    NSLog(
      "AGENT_DEVICE_RUNNER_TEXT_ENTRY_KEYBOARD_SETTLE commandId=%@ outcome=%@",
      commandId ?? "",
      outcome == .settled ? "settled" : "expired"
    )
  }
#endif
}
