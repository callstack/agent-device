import XCTest

// The simulator `fill` route that replaces a focused input's value with one accessibility value set
// instead of a clear and per-character keystrokes. Physical devices keep the keystroke route:
// AXRuntime reports no application to a runner on a device.
extension RunnerTests {
  /// Whether a request can set its value in one accessibility change, decided before anything is
  /// dispatched. A request that needs keystrokes keeps them: `type` appends at the caret,
  /// `--delay-ms` asks for paced characters, and a newline is a return key press.
  static func fillRequestUsesAccessibilityValue(mode: TextTypingRepairMode, text: String, delaySeconds: Double) -> Bool {
    mode == .replacement && delaySeconds <= 0 && !text.contains(where: { $0 == "\n" || $0 == "\r" })
  }

  /// Whether an input kind takes an accessibility value set that its read-back can verify. A secure
  /// field or a masked value cannot be read back, so it keeps the keystroke route.
  static func inputAcceptsAccessibilityValue(elementType: XCUIElement.ElementType, valueRead: TextValueRead) -> Bool {
    switch elementType {
    case .textField, .searchField, .textView:
      if case .text = valueRead { return true }
      return false
    default:
      return false
    }
  }

#if os(iOS) && targetEnvironment(simulator)
  /// Replaces the focused input's value through accessibility and confirms it with the replacement
  /// read-back policy, reading the same accessibility element. Nil when the request or the input
  /// needs keystrokes, when the application's first responder is not the input the focus step
  /// bound, or when the value set raised. In each nil case nothing was dispatched, so the caller
  /// types as before.
  @MainActor
  func fillThroughAccessibilityValue(
    app: XCUIApplication,
    target: TextEntryTarget,
    text: String,
    delaySeconds: Double,
    mode: TextTypingRepairMode,
    commandId: String?
  ) throws -> TextEntryResult? {
    guard Self.fillRequestUsesAccessibilityValue(mode: mode, text: text, delaySeconds: delaySeconds) else {
      return nil
    }
    let startedAt = Date()
    var reader = TextEntryReader(target: target) { try self.resolveTextEntryInput(app: app, target: $0) }
    guard let input = try reader.input(), let snapshot = input.snapshot,
      Self.inputAcceptsAccessibilityValue(elementType: snapshot.elementType, valueRead: textValueRead(for: snapshot)),
      let processIdentifier = Self.processIdentifier(of: app),
      let focused = RunnerAXFocusedTextInput.lookUp(forProcessIdentifier: pid_t(processIdentifier)),
      let before = focused.read(),
      Self.accessibilityInputMatches(
        readIdentifier: before.identifier,
        readFrame: before.frame,
        identifier: snapshot.identifier,
        frameOnScreen: input.frameOnScreen
      )
    else {
      return nil
    }
    let elementType = elementTypeName(snapshot.elementType)
    let placeholder = snapshot.placeholderValue
    let contentTranslation = input.contentTranslation
    let snapshotFrame = snapshot.frame
    func observation(_ read: RunnerAXTextInputRead) -> TextEntryObservation? {
      // A nil value is an empty field, as the shared `textValueRead(for:)` reads it.
      let value = read.value ?? ""
      guard !Self.isMaskedTextValue(value) else { return nil }
      return TextEntryObservation(
        value: Self.isPlaceholderText(value, placeholder: placeholder) ? "" : value,
        identity: TextEntryElementIdentity(
          identifier: read.identifier.isEmpty ? nil : read.identifier,
          elementType: elementType,
          frame: Self.snapshotFrame(
            ofScreenFrame: read.frame, contentTranslation: contentTranslation, resolvedSnapshotFrame: snapshotFrame
          )
        ),
        isFocused: true
      )
    }
    let baseline = observation(before)
    let setStartedAt = Date()
    let delivered = focused.replaceValue(text)
    logTextEntryPhase(commandId: commandId, phase: "ax-set", startedAt: setStartedAt, chars: text.count, mode: mode)
    guard delivered else {
      return nil
    }
    let verifyStartedAt = Date()
    var result = try observeAccessibilityValueReplacement(
      app: app,
      target: reader.target,
      focused,
      requested: text,
      baseline: baseline,
      observation: observation
    )
    logTextEntryPhase(commandId: commandId, phase: "verify", startedAt: verifyStartedAt, chars: text.count, mode: mode)
    logTextEntryPhase(commandId: commandId, phase: "total", startedAt: startedAt, chars: text.count, mode: mode)
    result.textEntryRoute = "accessibility-value"
    return result
  }

  /// Polls the element the value was set on until the replacement policy settles. An app that owns
  /// the value re-applies it after the change, so one read straight after the set cannot show what
  /// the field keeps.
  private func observeAccessibilityValueReplacement(
    app: XCUIApplication,
    target: TextEntryTarget,
    _ focused: RunnerAXFocusedTextInput,
    requested: String,
    baseline: TextEntryObservation?,
    observation: (RunnerAXTextInputRead) -> TextEntryObservation?
  ) throws -> TextEntryResult {
    var confirmation = ReplacementTextEntryConfirmation(requested: requested, baseline: baseline, startedAt: Date())
    while true {
      // A read that raised shows nothing about the field. The keystroke route's evidence tells an
      // input the app removed after delivery from one that cannot be read.
      guard let read = focused.read() else {
        let inputIsGone = try boundTextEntryInputIsGone(app: app, target: target)
        if target.boundIdentity != nil && inputIsGone {
          NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_INPUT_REMOVED_AFTER_DELIVERY")
        }
        return Self.accessibilityReadLostResult(
          requested: requested, inputIsGone: inputIsGone, isBound: target.boundIdentity != nil
        )
      }
      // A masked value is unreadable, which the keystroke route also leaves unverified.
      guard let observed = observation(read) else {
        return TextEntryResult(verified: nil, repaired: false, expectedText: requested, observedText: nil)
      }
      if let result = confirmation.observe(observed, at: Date()) {
        return result
      }
      sleepFor(TextEntryTiming.pollInterval)
    }
  }
#endif

  /// The answer when the read-back raised after the value was set. An input the app removed after
  /// delivery, as an auto-submitting code field does, is unverified success, and so is a target the
  /// focus step never bound. Only a bound target whose input is still there did not observe the
  /// commit, as `observeReplacementTextEntry` answers.
  static func accessibilityReadLostResult(requested: String, inputIsGone: Bool, isBound: Bool) -> TextEntryResult {
    TextEntryResult(
      verified: nil,
      repaired: false,
      expectedText: requested,
      observedText: nil,
      failure: isBound && !inputIsGone ? .commitNotObserved : nil
    )
  }

  /// A screen frame in the snapshot space the keystroke route reports targets in. An `.unknown`
  /// vector cannot convert a screen frame, so the frame the resolution snapshot reported stands in.
  static func snapshotFrame(
    ofScreenFrame frame: CGRect,
    contentTranslation: TextEntryContentTranslation,
    resolvedSnapshotFrame: CGRect
  ) -> CGRect {
    switch contentTranslation {
    case .known(let offset): return frame.offsetBy(dx: -offset.width, dy: -offset.height)
    case .none: return frame
    case .unknown: return resolvedSnapshotFrame
    }
  }

  /// Whether the accessibility first responder is the input the focus step bound: the same
  /// identifier when the input has one, otherwise the same screen frame.
  static func accessibilityInputMatches(
    readIdentifier: String,
    readFrame: CGRect,
    identifier: String,
    frameOnScreen: CGRect?
  ) -> Bool {
    if !identifier.isEmpty || !readIdentifier.isEmpty {
      return identifier == readIdentifier
    }
    guard let frameOnScreen, !frameOnScreen.isEmpty else { return false }
    let tolerance: CGFloat = 1
    return abs(frameOnScreen.minX - readFrame.minX) <= tolerance
      && abs(frameOnScreen.minY - readFrame.minY) <= tolerance
      && abs(frameOnScreen.width - readFrame.width) <= tolerance
      && abs(frameOnScreen.height - readFrame.height) <= tolerance
  }
}
