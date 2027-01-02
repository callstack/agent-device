import XCTest

// Text typing, verification, and repair. Kept separate from focus/readiness so each
// text-entry policy remains a bounded review surface.
extension RunnerTests {
  @MainActor
  func typeTextReliably(
    app: XCUIApplication,
    target: TextEntryTarget,
    text: String,
    delaySeconds: Double,
    repairMode: TextTypingRepairMode = .none,
    xCTestUnavailable: Bool = false,
    synthesizer: any TextEntrySynthesizing,
    command: Command? = nil
  ) throws -> TextEntryResult {
    var command = command
    let commandId = command?.commandId
    let totalStartedAt = Date()
#if os(iOS) && targetEnvironment(simulator)
    var app = app
#endif
    let resolve = { (target: TextEntryTarget) in try self.resolveTextEntryInput(app: app, target: target) }
    var reader = TextEntryReader(target: target, resolve: resolve)
    guard !text.isEmpty else {
      // Replacing a field WITH the empty string is the clear-field primitive (#2063): the typing
      // is vacuous but the clear is not. Returning here unconditionally left the old value in
      // place while the response reported "typed". Append (`type`) and unrepaired entry stay
      // no-ops, which is what an empty payload means for them.
      if repairMode == .replacement {
        guard let initial = try reader.input() else {
          // No resolvable input means no clear happened — including the synthesized
          // first-responder route, whose target carries no element. Success here would claim a
          // clear the runner never performed.
          logTextEntryPhase(commandId: commandId, phase: "total", startedAt: totalStartedAt, chars: 0, mode: repairMode)
          return TextEntryResult(
            verified: nil,
            repaired: false,
            expectedText: "",
            observedText: nil,
            failure: .notFocused
          )
        }
        let before = textEntryObservation(for: initial)
        if let failure = try clearTextInput(app: app, reader: &reader, endsEntry: true) {
          logTextEntryPhase(commandId: commandId, phase: "total", startedAt: totalStartedAt, chars: 0, mode: repairMode)
          return TextEntryResult(verified: nil, repaired: false, expectedText: "", observedText: nil, failure: failure)
        }
        // nil means the value is unreadable (secure fields), not "not empty": leave `verified`
        // nil there rather than reporting a mismatch the runner cannot actually observe.
        let cleared = try reader.input()
        let observed = editableTextValue(for: cleared?.attributes, treatingPlaceholderAsEmpty: true)
        logTextEntryPhase(commandId: commandId, phase: "total", startedAt: totalStartedAt, chars: 0, mode: repairMode)
        if let result = Self.unprovenPlaceholderClear(before: before, after: textEntryObservation(for: cleared)) {
          return result
        }
        return TextEntryResult(
          verified: observed.map { $0.isEmpty },
          repaired: false,
          expectedText: "",
          observedText: observed
        )
      }
      logTextEntryPhase(commandId: commandId, phase: "total", startedAt: totalStartedAt, chars: 0, mode: repairMode)
      return TextEntryResult(verified: true, repaired: false, expectedText: "", observedText: "")
    }
    if repairMode == .replacement,
      Self.shouldUseSynthesizedFirstResponderReplacement(
        hasResolvedElement: target.element != nil,
        hasRefreshPoint: target.refreshPoint != nil,
        xCTestUnavailable: xCTestUnavailable
      )
    {
      switch try runSynthesizedReplacementRoute(
        SynthesizedReplacementRequest(
          app: app,
          target: target,
          text: text,
          delaySeconds: delaySeconds,
          synthesizer: synthesizer,
          commandId: commandId,
          startedAt: totalStartedAt
        )
      ) {
      case .notApplicable:
        break
      case .completed(let result):
        return result
      case .fallback(let fallbackTarget):
        // Synthesis may have cleared the field already, and a route never changes after an edit.
        command?.simulatorFieldEdits = nil
        reader = TextEntryReader(target: fallbackTarget, resolve: resolve)
      }
    }
    let shouldUseSynthesizedFirstResponderType = Self.shouldUseSynthesizedFirstResponderType(
      repairMode: repairMode,
      text: text,
      fromTapWitness: reader.target.origin == .tapWitness,
      softwareKeyboardVisible: isKeyboardVisible(app: app)
    )
    let initialResolveStartedAt = Date()
#if os(iOS) && targetEnvironment(simulator)
    var initialTarget = try reader.input()
    let keyboardReceiver = initialTarget == nil && reader.target.origin == .focusedInput && isKeyboardVisible(app: app)
    let tapLostFocus = reader.target.origin == .tapWitness && initialTarget?.snapshot.flatMap(keyboardFocus(of:)) == false
    if initialTarget == nil || tapLostFocus, !keyboardReceiver, let command, isBareAppendType(command), let reply = notificationReply() {
      clearRememberedTextEntryTap()
      app = springboard
      reader = TextEntryReader(target: try reply.get(), resolve: resolve)
      initialTarget = try reader.input()
    }
#else
    let initialTarget = try reader.input()
    let keyboardReceiver = initialTarget == nil && reader.target.origin == .focusedInput && isKeyboardVisible(app: app)
#endif
    let currentText = editableTextValue(for: initialTarget?.attributes, treatingPlaceholderAsEmpty: true)
    let initialText = repairMode == .append ? currentText : nil
    let expectedText = expectedTextEntryValue(typedText: text, mode: repairMode, initialText: initialText)
    var textEntryRoute: String?
    logTextEntryPhase(
      commandId: commandId,
      phase: "initial-resolve",
      startedAt: initialResolveStartedAt,
      chars: text.count,
      mode: repairMode
    )

    // Dispatching text through XCTest without a resolved target or evidence of a focused
    // responder records a test failure. That tears down the long-lived runner and turns a
    // single invalid request into a restart cascade, so fail before entering that channel.
    guard initialTarget != nil || keyboardReceiver else {
      logTextEntryPhase(
        commandId: commandId,
        phase: "total",
        startedAt: totalStartedAt,
        chars: text.count,
        mode: repairMode
      )
      return TextEntryResult(
        verified: nil,
        repaired: false,
        expectedText: expectedText,
        observedText: nil,
        failure: .notFocused
      )
    }

    var entryBaseline: TextEntryObservation?
    if repairMode == .replacement {
      guard initialTarget != nil else {
        logTextEntryPhase(commandId: commandId, phase: "total", startedAt: totalStartedAt, chars: text.count, mode: repairMode)
        return TextEntryResult(verified: nil, repaired: false, expectedText: expectedText, observedText: nil)
      }
#if os(iOS) && targetEnvironment(simulator)
      if #available(iOS 27.1, *), command?.simulatorFieldEdits == true,
         delaySeconds == 0, text.utf16.count <= 64,
         text.rangeOfCharacter(from: .controlCharacters) == nil,
         let snapshot = initialTarget?.snapshot, snapshot.elementType == .textField,
         !snapshot.identifier.isEmpty, snapshotHasKeyboardFocus(snapshot),
         !Self.textMatchesPlaceholder(text, placeholder: snapshot.placeholderValue),
         let oldValue = editableTextValue(for: snapshot, treatingPlaceholderAsEmpty: true),
         [.empty, .text(oldValue)].contains(textValueForClear(snapshot)),
         let pid = Self.processIdentifier(of: app) {
        let field = RunnerSimulatorField.bind(snapshot, pid: pid_t(pid))
        if let field, field.prepareToReplace(oldValue) {
          reader.simulatorField = field
          NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_ROUTE route=simulator-field-edits")
        } else {
          NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_ROUTE route=simulator-field-edits outcome=unavailable reason=%@",
                field == nil ? "the focused field could not be bound" : "the text could not be selected")
          // Nothing is edited yet, but selecting can move the focus: no key goes out before a fresh read.
          reader.dispatch {}
          guard let current = try reader.input()?.snapshot, snapshotHasKeyboardFocus(current) else {
            return TextEntryResult(
              verified: nil, repaired: false, expectedText: expectedText, observedText: nil, failure: .clearNotObserved
            )
          }
        }
      }
#endif
      if !reader.replacesSelection, textValueForClear(try reader.input()?.attributes) != .empty {
        let clearStartedAt = Date()
        let clearFailure = try clearTextInput(app: app, reader: &reader, endsEntry: false)
        logTextEntryPhase(
          commandId: commandId,
          phase: "clear",
          startedAt: clearStartedAt,
          chars: text.count,
          mode: repairMode
        )
        if let clearFailure {
          logTextEntryPhase(commandId: commandId, phase: "total", startedAt: totalStartedAt, chars: text.count, mode: repairMode)
          return TextEntryResult(
            verified: nil, repaired: false, expectedText: expectedText, observedText: nil, failure: clearFailure
          )
        }
      } else {
        try requireKeyboardFocus(&reader)
      }
      entryBaseline = textEntryObservation(for: try reader.input())
    }

    // The shape this command posts, decided once: a spaced per-character plan, a peeled warmup plus
    // the rest, or one burst. The delivery budget below charges this array and the dispatch loops
    // below post it, so a refusal cannot come from an estimate of a plan the runner never ran
    // (#2955). The warmup peel is charged here even though only the burst route performs it, and
    // the spaced route skips it: a spaced plan already posts per character.
    let synthesizedTypePlan = Self.synthesizedTextPlan(
      characterCount: text.count,
      delaySeconds: delaySeconds,
      selectsExistingText: false,
      peelsWarmupCharacter: repairMode != .none
    )
    // One answer for the whole command, not one per post. The synthesized pace is slowed for fields
    // whose app owns the value, and a burst that long outlasts the command while the runner is still
    // posting it, so the ceiling is charged the whole command: charging the chunk instead made 215
    // characters look like 1 + 214, each inside the budget.
    let synthesizedTypeCarriesTheCommand = !SynthesizedDeliveryBudget.exceeds(synthesizedTypePlan)

    // Application-wide typing is the only channel left for this post: it is what the command's budget
    // falls back to, and what private synthesis falls back to. The route cannot read the value back
    // afterwards, so the text arrives unverified either way. The refusal is charged the whole command
    // and the post is a chunk of it, so the log names both lengths.
    func typeApplicationWide(_ value: String, reason: String) {
      NSLog(
        "AGENT_DEVICE_RUNNER_TEXT_ENTRY_ROUTE route=xctest-application-fallback reason=%@ chars=%d commandChars=%d",
        reason,
        value.count,
        text.count
      )
      textEntryRoute = "xctest-application-fallback"
      reader.dispatch { app.typeText(value) }
    }

    func typeIntoCurrentTarget(_ value: String) throws -> TextEntryFailure? {
      let interrupted: TextEntryFailure = textEntryRoute == nil ? .clearNotObserved : .commitNotObserved
#if os(iOS) && targetEnvironment(simulator)
      if let field = reader.simulatorField {
        textEntryRoute = "simulator-field-edits"
        return reader.dispatch { field.insert(value) } ? nil : interrupted
      }
#endif
      let currentTarget: ResolvedTextEntryInput?
      do {
        currentTarget = try inputForTextPost(&reader)
      } catch is ClearFocusLost {
        return interrupted
      }
      if currentTarget == nil && reader.focusedClear != nil { return interrupted }
#if os(iOS)
      if shouldUseSynthesizedFirstResponderType {
        guard currentTarget != nil else {
          return .notFocused
        }
        textEntryRoute = "synthesized-first-responder"
        NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_ROUTE route=synthesized-first-responder")
        switch reader.dispatch({ synthesizer.enterText(app: app, text: value, replacingExistingText: false) }) {
        case .continueTyping:
          return nil
        case .fallback:
          return .synthesisUnavailable
        case .raise(let message):
          NSException(
            name: NSExceptionName.internalInconsistencyException,
            reason: message ?? "private XCTest text synthesis failed"
          ).raise()
        }
      }
#endif
      if let currentTarget {
        textEntryRoute = "xctest-element"
        reader.dispatch { currentTarget.element.typeText(value) }
        return nil
      } else if reader.target.boundIdentity == nil && reader.target.origin == .focusedInput && isKeyboardVisible(app: app) {
#if os(iOS)
        // Two ways this post leaves the synthesized channel, and both hand the text to
        // application-wide typing: the command's own budget refused it, or XCTest's private synthesis
        // is unavailable. This branch's target has no element to type into, so nothing can be read
        // back afterwards: the value arrives unverified either way.
        guard synthesizedTypeCarriesTheCommand else {
          typeApplicationWide(value, reason: "delivery-budget")
          return nil
        }
        textEntryRoute = "synthesized-first-responder"
        NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_ROUTE route=synthesized-first-responder")
        switch reader.dispatch({ synthesizer.enterText(app: app, text: value, replacingExistingText: false) }) {
        case .fallback:
          typeApplicationWide(value, reason: "synthesis-unavailable")
        case .raise(let message):
          NSException(
            name: NSExceptionName.internalInconsistencyException,
            reason: message ?? "private XCTest text synthesis failed"
          ).raise()
        case .continueTyping:
          break
        }
#else
        reader.dispatch { app.typeText(value) }
#endif
        return nil
      }
      return .notFocused
    }

    func dispatchFailureResult(_ failure: TextEntryFailure) -> TextEntryResult {
      TextEntryResult(
        verified: nil,
        repaired: false,
        expectedText: expectedText,
        observedText: nil,
        textEntryRoute: textEntryRoute,
        failure: failure
      )
    }

    func pauseAfterWarmupRead() {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
      textEntryWarmupPauseForTesting?()
#endif
      reader.dispatch { sleepFor(TextEntryTiming.pollInterval) }
    }

    func readBackWarmupCharacter(_ peeledCharacter: String) throws {
      // A route with an element reads the peeled character back and waits up to `warmupValueTimeout`
      // for the app to accept it. The route that had to be budgeted has no element, so its expected
      // value is nil and this is the plan's one charged poll.
      let warmupExpectedText = expectedTextEntryValue(
        typedText: peeledCharacter,
        mode: repairMode,
        initialText: initialText
      )
      guard let warmupExpectedText else {
        sleepFor(TextEntryTiming.pollInterval)
        return
      }
      let deadline = Date().addingTimeInterval(TextEntryTiming.warmupValueTimeout)
      while Date() < deadline {
        let observed = textValueRead(for: try reader.input()?.attributes)
        if !observed.warmupReadIsPending(expectedText: warmupExpectedText) {
          if observed == .unreadable { pauseAfterWarmupRead() }
          return
        }
        pauseAfterWarmupRead()
      }
    }

    // One pass over the plan the budget charged: each step posts its slice and takes the wait the
    // plan carries, so the shape a refusal was measured against is the shape dispatched (#2955).
    var sawWarmupPost = false
    var planFailure: TextEntryResult?
    var stepStartedAt = Date()
    let pacedStartedAt = Date()
    try runSynthesizedTextPlan(
      synthesizedTypePlan,
      text: text,
      post: { slice, _ in
        stepStartedAt = Date()
        if let failure = try typeIntoCurrentTarget(slice) {
          planFailure = dispatchFailureResult(failure)
          return .stop
        }
        return .posted
      },
      waitAfterWarmupCharacter: { peeledCharacter in
        let warmupStartedAt = Date()
        try readBackWarmupCharacter(peeledCharacter)
        logTextEntryPhase(
          commandId: commandId,
          phase: "warmup",
          startedAt: warmupStartedAt,
          chars: 1,
          mode: repairMode
        )
      },
      didPostStep: { step in
        guard !synthesizedTypePlan.pacesEveryCharacter else {
          return
        }
        let phase: String
        if step.warmsUpField {
          phase = "type-first"
          sawWarmupPost = true
        } else {
          phase = sawWarmupPost ? "type-remaining" : "type-all"
        }
        logTextEntryPhase(
          commandId: commandId,
          phase: phase,
          startedAt: stepStartedAt,
          chars: step.characterCount,
          mode: repairMode
        )
      }
    )
    if synthesizedTypePlan.pacesEveryCharacter {
      // Paced delivery is one paced burst: the phase covers every post and names the whole text
      // rather than its last character.
      logTextEntryPhase(
        commandId: commandId,
        phase: "type-delayed",
        startedAt: pacedStartedAt,
        chars: text.count,
        mode: repairMode
      )
    }
    // A stopped plan must answer before touching the target: the input can be gone by now. That
    // failure is already typed.
    if let failure = planFailure {
      return failure
    }
    if repairMode == .none {
      logTextEntryPhase(commandId: commandId, phase: "total", startedAt: totalStartedAt, chars: text.count, mode: repairMode)
      return TextEntryResult(
        verified: nil,
        repaired: false,
        expectedText: nil,
        observedText: nil,
        textEntryRoute: textEntryRoute
      )
    }
    let verifyStartedAt = Date()
    var result: TextEntryResult
    if repairMode == .replacement {
      result = try observeReplacementTextEntry(app: app, reader: &reader, requested: text, baseline: entryBaseline)
    } else {
      result = try verifyAppendTextEntryWithRepairIfNeeded(app: app, reader: &reader, expectedText: expectedText)
    }
    logTextEntryPhase(
      commandId: commandId,
      phase: "verify",
      startedAt: verifyStartedAt,
      chars: text.count,
      mode: repairMode
    )
    logTextEntryPhase(commandId: commandId, phase: "total", startedAt: totalStartedAt, chars: text.count, mode: repairMode)
    result.textEntryRoute = textEntryRoute
    return result
  }

  func logTextEntryPhase(
    commandId: String?,
    phase: String,
    startedAt: Date,
    chars: Int,
    mode: TextTypingRepairMode
  ) {
    NSLog(
      "AGENT_DEVICE_RUNNER_TEXT_ENTRY_PHASE commandId=%@ phase=%@ durationMs=%.1f chars=%d mode=%@",
      commandId ?? "",
      phase,
      Date().timeIntervalSince(startedAt) * 1000.0,
      chars,
      textEntryModeName(mode)
    )
  }

  func textEntryModeName(_ mode: TextTypingRepairMode) -> String {
    switch mode {
    case .none:
      return "none"
    case .append:
      return "append"
    case .replacement:
      return "replacement"
    }
  }

  private func observeReplacementTextEntry(
    app: XCUIApplication,
    reader: inout TextEntryReader,
    requested: String,
    baseline: TextEntryObservation?
  ) throws -> TextEntryResult {
    var confirmation = ReplacementTextEntryConfirmation(
      requested: requested, baseline: baseline, startedAt: Date(), replacesSelection: reader.replacesSelection
    )
    while true {
      guard let input = try reader.input() else {
        let target = reader.target
        let inputIsGone = try boundTextEntryInputIsGone(app: app, target: target)
        let failure: TextEntryFailure? = target.boundIdentity != nil && !inputIsGone
          ? .commitNotObserved : nil
        if target.boundIdentity != nil && failure == nil {
          NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_INPUT_REMOVED_AFTER_DELIVERY")
        }
        return TextEntryResult(verified: nil, repaired: false, expectedText: requested, observedText: nil, failure: failure)
      }
      guard let observed = textEntryObservation(for: input) else {
        return TextEntryResult(verified: nil, repaired: false, expectedText: requested, observedText: nil)
      }
      if let result = confirmation.observe(observed, at: Date()) {
        if result.unconfirmed != nil {
          NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_UNCONFIRMED expectedLength=%d observedLength=%d repaired=0", requested.count, observed.value.count)
        }
        return result
      }
      reader.dispatch { sleepFor(TextEntryTiming.pollInterval) }
    }
  }

  func verifyAppendTextEntryWithRepairIfNeeded(
    app: XCUIApplication,
    reader: inout TextEntryReader,
    expectedText: String?
  ) throws -> TextEntryResult {
    if try reader.input() == nil, reader.target.boundIdentity != nil {
      guard try boundTextEntryInputIsGone(app: app, target: reader.target) else {
        return TextEntryResult(
          verified: nil,
          repaired: false,
          expectedText: expectedText,
          observedText: nil,
          failure: .commitNotObserved
        )
      }
      // Every character was delivered and the app then removed the input, as an auto-submitting
      // code field does. Its value can no longer be read back.
      NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_INPUT_REMOVED_AFTER_DELIVERY")
      return TextEntryResult(verified: nil, repaired: false, expectedText: expectedText, observedText: nil)
    }
    let initialResult = try verifyAppendTextEntry(
      reader: &reader,
      expectedText: expectedText,
      repaired: false
    )
#if os(iOS)
    guard initialResult.verified == false,
          let expectedText = initialResult.expectedText
    else {
      return initialResult
    }
    guard try shouldRepairAppendTextEntry(
      reader: &reader,
      expectedText: expectedText
    ) else {
      return try verifyAppendTextEntry(
        reader: &reader,
        expectedText: expectedText,
        repaired: false
      )
    }
    guard Self.textEntryRepairCanTarget(boundIdentity: reader.target.boundIdentity) else {
      NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_REPAIR_REFUSED reason=unidentified-input")
      return try verifyAppendTextEntry(
        reader: &reader,
        expectedText: expectedText,
        repaired: false
      )
    }

    guard let repairTarget = try reader.input() else {
      return initialResult
    }
    let observedText = appendTextEntryValue(for: repairTarget)
    if observedText == "" {
      return try verifyAppendTextEntry(reader: &reader, expectedText: expectedText, repaired: false)
    }
    NSLog(
      "AGENT_DEVICE_RUNNER_REPAIR_TEXT_ENTRY expectedLength=%d observedLength=%d",
      expectedText.count,
      observedText?.count ?? 0
    )
    return try repairAppendTextEntry(app: app, reader: &reader, expectedText: expectedText)
#else
    return initialResult
#endif
  }

#if os(iOS)
  // The original append has already posted. A stopped repair cannot claim that nothing was typed.
  func repairAppendTextEntry(
    app: XCUIApplication,
    reader: inout TextEntryReader,
    expectedText: String
  ) throws -> TextEntryResult {
    let unconfirmed = TextEntryResult(
      verified: nil, repaired: false, expectedText: expectedText, observedText: nil, failure: .commitNotObserved
    )
    do {
      guard try clearTextInput(app: app, reader: &reader, endsEntry: false) == nil else { return unconfirmed }
      guard let input = try inputForTextPost(&reader) else { return unconfirmed }
      reader.dispatch { input.element.typeText(expectedText) }
    } catch is ClearFocusLost, is TextEntryFocusNotConfirmed {
      return unconfirmed
    }
    return try verifyAppendTextEntry(reader: &reader, expectedText: expectedText, repaired: true)
  }
#endif

  private func verifyAppendTextEntry(
    reader: inout TextEntryReader,
    expectedText: String?,
    repaired: Bool
  ) throws -> TextEntryResult {
    var targetInput = try reader.input()
    var observedText = appendTextEntryValue(for: targetInput)
#if os(iOS)
    // The app may show the text a moment after it was typed, so one empty read is not a cleared field.
    let echoDeadline = Date().addingTimeInterval(TextEntryTiming.verificationStabilityWindow)
    while expectedText?.isEmpty == false, observedText == "", Date() < echoDeadline {
      reader.dispatch { sleepFor(TextEntryTiming.pollInterval) }
      targetInput = try reader.input()
      observedText = appendTextEntryValue(for: targetInput)
    }
#endif
    guard let expectedText, let observedText else {
      return TextEntryResult(
        verified: nil,
        repaired: repaired,
        expectedText: expectedText,
        observedText: observedText
      )
    }
    guard textEntryValueMatchesExpected(
      targetInput?.attributes.elementType,
      observedText: observedText,
      expectedText: expectedText
    ) else {
      return appendTextEntryMismatch(expectedText: expectedText, observedText: observedText, repaired: repaired)
    }
    let stableDeadline = Date().addingTimeInterval(TextEntryTiming.verificationStabilityWindow)
    var latestObservedText = observedText
    while Date() < stableDeadline {
      reader.dispatch { sleepFor(TextEntryTiming.pollInterval) }
      let nextInput = try reader.input()
      guard let nextObservedText = appendTextEntryValue(for: nextInput) else {
        return TextEntryResult(verified: nil, repaired: repaired, expectedText: expectedText, observedText: nil)
      }
      latestObservedText = nextObservedText
      guard textEntryValueMatchesExpected(
        nextInput?.attributes.elementType,
        observedText: nextObservedText,
        expectedText: expectedText
      ) else {
        return appendTextEntryMismatch(expectedText: expectedText, observedText: nextObservedText, repaired: repaired)
      }
    }
    return TextEntryResult(
      verified: true,
      repaired: repaired,
      expectedText: expectedText,
      observedText: latestObservedText
    )
  }

  private func appendTextEntryValue(for input: ResolvedTextEntryInput?) -> String? {
#if os(iOS)
    switch textValueForClear(input?.attributes) {
    case .empty, .placeholder: return ""
    case .text(let value): return value
    case .unreadable: return nil
    }
#else
    return editableTextValue(for: input?.attributes)
#endif
  }

  private func appendTextEntryMismatch(
    expectedText: String,
    observedText: String,
    repaired: Bool
  ) -> TextEntryResult {
#if os(iOS)
    // CONSERVATIVE: The app may have consumed and cleared the text. Repair could submit it again.
    if observedText.isEmpty {
      return TextEntryResult(
        verified: nil, repaired: repaired, expectedText: expectedText,
        observedText: observedText, failure: .emptyAppendReadBack
      )
    }
#endif
    return TextEntryResult(
      verified: false, repaired: repaired, expectedText: expectedText, observedText: observedText
    )
  }

  private func textEntryValueMatchesExpected(
    _ elementType: XCUIElement.ElementType?,
    observedText: String,
    expectedText: String
  ) -> Bool {
    if observedText == expectedText {
      return true
    }
    guard elementType != .textView else {
      return false
    }
    return observedText == Self.textEntryRequestWithoutSubmitKeys(expectedText)
  }

  private func expectedTextEntryValue(
    typedText: String,
    mode: TextTypingRepairMode,
    initialText: String?
  ) -> String? {
    switch mode {
    case .none:
      return nil
    case .append:
      guard let initialText else {
        return nil
      }
      return initialText + typedText
    case .replacement:
      return typedText
    }
  }

#if os(iOS)
  private func shouldRepairAppendTextEntry(
    reader: inout TextEntryReader,
    expectedText: String
  ) throws -> Bool {
    let deadline = Date().addingTimeInterval(TextEntryTiming.verificationStabilityWindow)
    repeat {
      let input = try reader.input()
      guard let observedText = appendTextEntryValue(for: input),
            !observedText.isEmpty,
            !textEntryValueMatchesExpected(input?.attributes.elementType, observedText: observedText, expectedText: expectedText),
            isLikelyDroppedCharacterTextEntryMismatch(observedText: observedText, expectedText: expectedText)
      else {
        return false
      }
      reader.dispatch { sleepFor(TextEntryTiming.pollInterval) }
    } while Date() < deadline
    return true
  }

  private func isLikelyDroppedCharacterTextEntryMismatch(observedText: String, expectedText: String) -> Bool {
    guard observedText.count < expectedText.count else {
      return false
    }
    let missingCharacterCount = expectedText.count - observedText.count
    guard missingCharacterCount <= max(2, expectedText.count / 4) else {
      return false
    }
    return Self.isOrderedSubsequence(observedText, of: expectedText)
  }
#endif
}
