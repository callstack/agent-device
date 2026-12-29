import XCTest

// XCTest key events can temporarily minimize the iOS software keyboard, on a simulator and on a
// physical device. Wait for the layout to recover after successful typing without sending
// another key (#5658).
extension RunnerTests {
  enum TextEntryKeyboardSettleTiming {
    static let timeout: TimeInterval = 2.0
    static let pollInterval: TimeInterval = 0.05
    /// The keyboard frame returns to its settled position when the restore animation starts, but
    /// the app's layout keeps animating around it for a few hundred milliseconds after (#5658: a
    /// press 0.28 s after the frame returned was still measured behind the keyboard). Once the
    /// keyboard left its settled position during this settle, hold the returning read for this
    /// long before answering. A settle that never saw the keyboard leave answers at once.
    static let stabilizationHold: TimeInterval = 0.5
  }

  enum TextEntryKeyboardSettleOutcome: Equatable {
    case settled
    case expired
  }

  /// One verdict over one read. `baseline` is the on-screen frame the command observed right
  /// after focus: a read equal to it settles without a wait. With a baseline, a frame stable away
  /// from it is a keyboard that has not returned to where the command observed it — iOS 27 reports
  /// the minimized keyboard as a stable on-screen frame (#5658) — so the wait runs on inside the
  /// window. Only a nil baseline lets two matching reads settle, because then a baseline match is
  /// unavailable and the matching reads are the whole stability signal. A keyboard whose frame
  /// lies wholly below the screen is hidden, not settled.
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
      if frame == baseline { return .settled }
      if baseline == nil && frame == previousFrame { return .settled }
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
    // Whether the keyboard left the position the settle would accept during this run, and since
    // when the returning read has been held. A settle that never saw a departure answers at once;
    // one that did holds the returning read for the stabilization window before answering.
    var deviated = false
    var heldSince: TimeInterval?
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
        let settlingReadVisible = frame.map { $0.minY < (screenHeight ?? .infinity) } ?? false
        if outcome == .expired || !deviated || !settlingReadVisible {
          return outcome
        }
        // The window is a bound: at the deadline the answer stands even if the hold did not run.
        if let heldSince,
           elapsed - heldSince >= TextEntryKeyboardSettleTiming.stabilizationHold || elapsed >= TextEntryKeyboardSettleTiming.timeout {
          return outcome
        }
      }
      // The hold tracks reads at the position the settle would accept: a baseline match, or for a
      // missing baseline two matching reads. Any other read is a departure that voids the hold.
      if let frame {
        let atSettledPosition = frame == baseline || (baseline == nil && frame == previousFrame)
        if atSettledPosition {
          if deviated && heldSince == nil { heldSince = elapsed }
        } else {
          deviated = true
          heldSince = nil
        }
      } else {
        if baseline != nil || keyboardObserved { deviated = true }
        heldSince = nil
      }
      keyboardObserved = true
      previousFrame = frame
      sleep(min(TextEntryKeyboardSettleTiming.pollInterval, TextEntryKeyboardSettleTiming.timeout - elapsed))
    }
  }

  /// Whether `frame` is a keyboard frame divided by the display scale, which a keyboard that is
  /// opening can report for a read or two: scaled back up, it is exactly as wide as the screen.
  static func keyboardFrameIsScaledDown(_ frame: CGRect, portraitSize: CGSize?, scale: CGFloat) -> Bool {
    guard let portraitSize, scale > 1 else { return false }
    return [portraitSize.width, portraitSize.height].contains { abs(frame.width * scale - $0) < 0.5 }
  }

  // A trailing Return can intentionally dismiss the keyboard.
  static func textEntryKeyboardSettleApplies(repairMode: TextTypingRepairMode, text: String) -> Bool {
    if textEntryRequestWithoutSubmitKeys(text) != text { return false }
    return !text.isEmpty || repairMode == .replacement
  }

#if os(iOS)
  func textEntryKeyboardFrame(app: XCUIApplication) -> CGRect? {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
    if let injected = textEntryKeyboardSettleReadForTesting { return injected() }
#endif
    return visibleKeyboardFrame(app: app)
  }

  /// The frame the settle waits for. The keyboard never returns to a scaled-down frame, so such a read
  /// is taken again. It still proves that a keyboard is up: when no read replaces it, it stays the
  /// baseline, and the settle waits out its window.
  @MainActor
  func textEntryKeyboardBaseline(app: XCUIApplication) -> CGRect? {
    var scaledDown: CGRect?
    for _ in 0..<5 {
      guard let frame = textEntryKeyboardFrame(app: app) else {
        if scaledDown == nil { return nil }
        continue
      }
      let portraitSize = soleDisplayPortraitSize()
      let scale = mainOwned.soleDisplayMeasurement?.scale ?? 1
      if !Self.keyboardFrameIsScaledDown(frame, portraitSize: portraitSize, scale: scale) { return frame }
      scaledDown = frame
    }
    return scaledDown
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
