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

  /// One verdict over one read. `baseline` is the on-screen frame the command observed right
  /// after focus: a read equal to it settles without a wait, and with no baseline an absent
  /// keyboard settles without a wait (a hardware keyboard adds nothing). A keyboard whose frame
  /// lies wholly below the screen is hidden, not settled.
  enum TextEntryKeyboardSettleStep: Equatable {
    case keepWaiting
    case settled
    case expired
  }

  static func textEntryKeyboardSettleStep(
    frame: CGRect?,
    previousFrame: CGRect?,
    baseline: CGRect?,
    screenHeight: CGFloat?,
    elapsed: TimeInterval,
    timeout: TimeInterval = TextEntryKeyboardSettleTiming.timeout
  ) -> TextEntryKeyboardSettleStep {
    if let frame {
      if frame.minY >= (screenHeight ?? .infinity) {
        return elapsed >= timeout ? .expired : .keepWaiting
      }
      if frame == baseline || frame == previousFrame {
        return .settled
      }
      return elapsed >= timeout ? .expired : .keepWaiting
    }
    if baseline == nil { return .settled }
    return elapsed >= timeout ? .expired : .keepWaiting
  }

  func runTextEntryKeyboardSettle(
    observe: () -> CGRect?,
    baseline: CGRect?,
    portraitSize: CGSize?,
    interfaceOrientation: Int,
    sleep: (TimeInterval) -> Void,
    now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
  ) -> TextEntryKeyboardSettleOutcome {
    let screenHeight = portraitSize.flatMap {
      Self.soleScreenReferenceFrame(portraitSize: $0, interfaceOrientation: interfaceOrientation)?.height
    }
    let startedAt = now()
    var previousFrame: CGRect?
    while true {
      let frame = observe()
      let elapsed = now() - startedAt
      switch Self.textEntryKeyboardSettleStep(
        frame: frame,
        previousFrame: previousFrame,
        baseline: baseline,
        screenHeight: screenHeight,
        elapsed: elapsed
      ) {
      case .settled:
        return .settled
      case .expired:
        return .expired
      case .keepWaiting:
        previousFrame = frame
        sleep(min(TextEntryKeyboardSettleTiming.pollInterval, TextEntryKeyboardSettleTiming.timeout - elapsed))
      }
    }
  }

  /// A text of only submit keys can make the app dismiss the keyboard on purpose, so the settle
  /// stays out of it. An empty text applies only to a replacement, whose clear posts key records.
  static func textEntryKeyboardSettleApplies(repairMode: TextTypingRepairMode, text: String) -> Bool {
    let remaining = textEntryRequestWithoutSubmitKeys(text)
    return !remaining.isEmpty || (text.isEmpty && repairMode == .replacement)
  }

#if os(iOS) && targetEnvironment(simulator)
  func textEntryKeyboardFrame(app: XCUIApplication) -> CGRect? {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
    if let injected = textEntryKeyboardSettleReadForTesting { return injected() }
#endif
    return visibleKeyboardFrame(app: app)
  }

  @MainActor
  func settleTextEntryKeyboard(app: XCUIApplication, baseline: CGRect?, commandId: String?) {
    let outcome = runTextEntryKeyboardSettle(
      observe: { self.textEntryKeyboardFrame(app: app) },
      baseline: baseline,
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
