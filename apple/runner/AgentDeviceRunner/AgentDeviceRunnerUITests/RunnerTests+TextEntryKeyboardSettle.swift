import XCTest

// The keyboard settle a successful `type` or `fill` makes before it answers ok on an iOS
// Simulator. On iOS 27 every XCTest key record attaches a virtual HID keyboard UIKit reads as a
// hardware keyboard, which minimizes the software keyboard and restores it about a second later
// (#5658), so a command can answer while the keyboard is dropping. The settle reads the keyboard
// frame until it holds one frame, or a bounded deadline ends the wait.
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
    return baseline == nil || elapsed >= timeout ? .settled : .keepWaiting
  }

  func runTextEntryKeyboardSettle(
    observe: () -> CGRect?,
    baseline: CGRect?,
    screenHeight: CGFloat?,
    sleep: (TimeInterval) -> Void,
    now: () -> Date = Date.init
  ) -> TextEntryKeyboardSettleOutcome {
    let startedAt = now()
    var previousFrame: CGRect?
    while true {
      let frame = observe()
      let elapsed = now().timeIntervalSince(startedAt)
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
        sleep(TextEntryKeyboardSettleTiming.pollInterval)
      }
    }
  }

  /// A text of only submit keys can make the app dismiss the keyboard on purpose, so the settle
  /// stays out of it. An empty text applies only to a replacement, whose clear posts key records.
  static func textEntryKeyboardSettleApplies(repairMode: TextTypingRepairMode, text: String) -> Bool {
    let remaining = textEntryRequestWithoutSubmitKeys(text)
    return !remaining.isEmpty || (text.isEmpty && repairMode == .replacement)
  }

  func settleTextEntryKeyboard(
    app: XCUIApplication,
    text: String,
    repairMode: TextTypingRepairMode,
    baseline: CGRect?,
    screenHeight: CGFloat?,
    commandId: String?
  ) {
    guard Self.textEntryKeyboardSettleApplies(repairMode: repairMode, text: text) else { return }
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
    // A simulator-lane test can replace the keyboard-frame read so the command's settle runs over
    // recorded frames while the command around it stays real.
    if let injected = textEntryKeyboardSettleReadForTesting {
      runTextEntryKeyboardSettle(
        observe: injected,
        baseline: baseline,
        screenHeight: screenHeight,
        sleep: { sleepFor($0) }
      )
      return
    }
#endif
    let outcome = runTextEntryKeyboardSettle(
      observe: { self.visibleKeyboardFrame(app: app) },
      baseline: baseline,
      screenHeight: screenHeight,
      sleep: { sleepFor($0) }
    )
    NSLog(
      "AGENT_DEVICE_RUNNER_TEXT_ENTRY_KEYBOARD_SETTLE commandId=%@ outcome=%@",
      commandId ?? "",
      outcome == .settled ? "settled" : "expired"
    )
  }
}
