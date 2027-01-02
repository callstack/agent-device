import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  /// Runs a `type` command. A focus step that could not confirm its input typed nothing, so it
  /// answers as `TEXT_INPUT_NOT_FOCUSED`.
  @MainActor
  func executeTypeCommand(activeApp: XCUIApplication, command: Command, notificationReply: TextEntryTarget? = nil) throws -> Response {
    do {
      return try typeCommandResponse(activeApp: activeApp, command: command, notificationReply: notificationReply)
    } catch is TextEntryFocusNotConfirmed {
      return textEntryFailureResponse(command.x == nil ? .notFocused : .focusTapMissed)
    }
  }

  func textEntryFailureResponse(_ failure: TextEntryFailure) -> Response {
    Response(ok: false, error: ErrorPayload(code: failure.wireCode, message: failure.message, hint: failure.hint))
  }

  @MainActor
  private func typeCommandResponse(activeApp: XCUIApplication, command: Command, notificationReply: TextEntryTarget?) throws -> Response {
    guard let text = command.text else {
      return Response(ok: false, error: ErrorPayload(message: "type requires text"))
    }
#if os(watchOS)
    return try watchTypeCommandResponse(activeApp: activeApp, command: command, text: text)
#endif
    let delaySeconds = Double(max(command.delayMs ?? 0, 0)) / 1000.0
    let textEntryMode = resolveTextEntryMode(command)
    let target: TextEntryTarget
    var resolvedCoordinateContext: SynthesizedCoordinateContext?
    // The shared runtime has already resolved this node as non-hittable and
    // deliberately selected Maestro's coordinate compatibility route.
    let maestroNonHittableCoordinateFallbackUsed: Bool? =
      command.allowNonHittableCoordinateFallback == true && command.x != nil && command.y != nil
      ? true
      : nil
    let focusStartedAt = Date()
#if os(iOS)
    let xCTestChannelPenalized = isSnapshotXCTestChannelPenalized(bundleId: mainOwned.bundleId)
    var resolvedCoordinateTarget: TextEntryTarget?
    // The penalty clock lapses while a tree stays unreadable to XCTest, so a coordinate replacement
    // reads the tree's windows itself, once: the XCTest focus route taps through an XCUICoordinate,
    // which needs the application snapshot. Every later step of this command reuses that read.
    let treeContext: SynthesizedCoordinateContext?
    if textEntryMode == .replacement && command.x != nil && command.y != nil {
      treeContext = try synthesizedCoordinateContext(app: activeApp)
    } else {
      treeContext = nil
    }
    // One value per command decides every XCTest-dependent step of the text entry: the route, the
    // replacement guard, and the typing, so a refusal never follows a dispatched tap.
    let xCTestUnavailable = xCTestChannelPenalized || treeContext?.treeUnreadable == true
    if Self.shouldUseResolvedCoordinateTextEntryRoute(
      repairMode: textEntryMode,
      hasX: command.x != nil,
      hasY: command.y != nil,
      xCTestUnavailable: xCTestUnavailable
    ), let x = command.x, let y = command.y {
      // Resolved before the tap: the focus it causes can move the field away from this point.
      // A replacement with no input at the point has nothing to bind to: its clear and its typed
      // text would reach the app-level first responder, so an empty point and a lookup that cannot
      // answer both refuse here, each under its own reason.
      let contentTranslation = liveContentTranslation(app: activeApp, reusing: treeContext)
      let inputAtPoint: TextInputAtPoint
      let inputsAtPoint: [ResolvedTextEntryInput]
      switch try coordinateTapTextInputIdentityAt(app: activeApp, x: x, y: y, contentTranslation: contentTranslation) {
      case .input(let input, let candidates):
        inputAtPoint = input
        inputsAtPoint = candidates
      case .absent:
        return noTextInputAtPointResponse()
      case .unavailable:
        return textInputProbeUnavailableResponse()
      }
      let context = treeContext
      switch try performSynthesizedTapGesture(app: activeApp, x: x, y: y, context: context) {
      case .performed:
        // The synthesized clear and typing reach whichever input holds focus, so where the point
        // lies on several inputs, the one the tap reached is bound before any keystroke.
        // The read that confirmed focus is reused, as on the XCTest route.
        let reached: (input: TextInputAtPoint, read: ResolvedTextEntryInput?)
        if inputsAtPoint.count > 1 {
          let confirmed = try textInputTheTapReached(candidates: inputsAtPoint, contentTranslation: contentTranslation)
          reached = (confirmed.input, confirmed.read)
        } else {
          reached = (inputAtPoint, nil)
        }
        resolvedCoordinateContext = context
        resolvedCoordinateTarget = TextEntryTarget(
          element: nil,
          refreshPoint: CGPoint(x: x, y: y),
          contentTranslation: contentTranslation,
          inputAtRefreshPoint: reached.input,
          postFocusRead: reached.read
        )
      case .refused(_, let refusal):
        return refusalResponse(refusal)
      }
    }
#else
    let xCTestUnavailable = false
    let treeContext: SynthesizedCoordinateContext? = nil
    let resolvedCoordinateTarget: TextEntryTarget? = nil
#endif
    var keyboardUpAtFocus = false
    if let resolvedCoordinateTarget {
      target = resolvedCoordinateTarget
    } else if let notificationReply {
      clearRememberedTextEntryTap()
      target = notificationReply
    } else {
      target = try focusTextInputForTextEntry(
        app: activeApp,
        x: command.x,
        y: command.y,
        reusingFocusedInput: textEntryMode == .replacement,
        tapContext: treeContext,
        onSoftwareKeyboard: { keyboardUpAtFocus = true }
      )
    }
    NSLog(
      "AGENT_DEVICE_RUNNER_TEXT_ENTRY_PHASE commandId=%@ phase=focus durationMs=%.1f chars=%d mode=%@",
      command.commandId ?? "",
      Date().timeIntervalSince(focusStartedAt) * 1000.0,
      text.count,
      textEntryModeName(textEntryMode)
    )
    if textEntryMode == .replacement {
#if os(iOS)
      let canReplaceResolvedFirstResponder = Self.shouldUseSynthesizedFirstResponderReplacement(
        hasResolvedElement: target.element != nil,
        hasRefreshPoint: target.refreshPoint != nil,
        xCTestUnavailable: xCTestUnavailable
      )
#else
      let canReplaceResolvedFirstResponder = false
#endif
      guard target.element != nil || canReplaceResolvedFirstResponder else {
        let message =
          (command.x != nil && command.y != nil)
          ? "no text input found at the provided coordinates to clear"
          : "no focused text input to clear"
        return Response(ok: false, error: ErrorPayload(message: message))
      }
    }
#if os(iOS)
    let observeKeyboard = !xCTestUnavailable && Self.textEntryKeyboardSettleApplies(
      repairMode: textEntryMode, text: text
    )
    let keyboardBaseline = observeKeyboard ? textEntryKeyboardBaseline(app: activeApp) : nil
    // A cold focus tap can expose a keyboard before XCTest can read its frame.
    if observeKeyboard && keyboardBaseline == nil && !keyboardUpAtFocus {
      keyboardUpAtFocus = keyboardElementExists(app: activeApp)
    }
#endif
    let textResult = try typeTextReliably(
      app: activeApp,
      target: target,
      text: text,
      delaySeconds: delaySeconds,
      repairMode: textEntryMode,
      xCTestUnavailable: xCTestUnavailable,
      synthesizer: PrivateXCTestTextEntrySynthesizer(),
      command: command
    )
    if let failure = textResult.failure {
      return textEntryFailureResponse(failure)
    }
    if textResult.verified == false {
      return Self.textEntryMismatchResponse(textEntryMode: textEntryMode, textResult: textResult)
    }
#if os(iOS)
    if observeKeyboard {
      settleTextEntryKeyboard(
        app: activeApp,
        baseline: keyboardBaseline,
        keyboardUpAtFocus: keyboardUpAtFocus,
        commandId: command.commandId
      )
    }
#endif
    let point = target.refreshPoint
    let frame: CGRect
    if let resolvedCoordinateContext {
      frame = resolvedCoordinateContext.geometry.windowOnScreen.rect
    } else if point != nil {
      // The text is already typed, so a frame that does not read leaves the reference size out.
      frame = heldAppFrame(app: activeApp) ?? .zero
    } else {
      // Bare `type` has no coordinate response to normalize. Avoid serializing the
      // application AX tree only to emit unused reference dimensions.
      frame = .zero
    }
    var data = DataPayload(
      message: textResult.repaired ? "typed after repair" : "typed",
      x: point.map { Double($0.x) },
      y: point.map { Double($0.y) },
      referenceWidth: frame.isEmpty ? nil : Double(frame.width),
      referenceHeight: frame.isEmpty ? nil : Double(frame.height),
      maestroNonHittableCoordinateFallbackUsed: maestroNonHittableCoordinateFallbackUsed,
      textEntryRoute: textResult.textEntryRoute
    )
    if let unconfirmed = textResult.unconfirmed {
      data.verification = "unconfirmed"
      data.requested = unconfirmed.requested
      data.before = unconfirmed.before
      data.after = unconfirmed.after
      data.target = TextEntryVerificationTargetPayload(
        resourceId: unconfirmed.target.identifier,
        className: unconfirmed.target.elementType,
        packageName: command.appBundleId,
        rect: SnapshotRect(unconfirmed.target.frame)
      )
    }
    return Response(ok: true, data: data)
  }

  /// Formats a `TEXT_ENTRY_MISMATCH` reply. Only a replacement fill on a readable, unambiguous
  /// field publishes `actual`; a field showing its placeholder string omits `actual`, like an
  /// unreadable field, and keeps the placeholder hint.
  static func textEntryMismatchResponse(
    textEntryMode: TextTypingRepairMode,
    textResult: TextEntryResult
  ) -> Response {
    let isReplacement = textEntryMode == .replacement
    return Response(
      ok: false,
      error: ErrorPayload(
        code: RunnerPassThroughErrorCode.textEntryMismatch,
        message: "text entry read-back did not match the requested text",
        hint: isReplacement
          ? Self.replacementMismatchHint(
            observedText: textResult.observedText, placeholderText: textResult.placeholderText
          )
          : nil,
        actual: isReplacement && textResult.placeholderText == nil ? textResult.observedText : nil
      )
    )
  }

  /// A field that reads back empty after the text was typed never received it. The usual cause is
  /// an overlay, such as a sheet or a development menu, that took the focus tap and the typing.
  /// A field that shows its placeholder string does not say whether it is empty.
  static func replacementMismatchHint(observedText: String?, placeholderText: String? = nil) -> String {
    let retry = "If it needs correction, retry fill with the full text and --delay-ms \(TextEntryTiming.recoveryDelayMilliseconds)."
    if let placeholderText {
      return "The field shows its placeholder \"\(placeholderText)\", so its value cannot tell whether it is empty or holds that text; an empty web field reports its placeholder as its value. Check the field with screenshot before retrying. \(retry)"
    }
    if observedText?.isEmpty == true {
      return "The field read back empty, so the tap may have landed on an overlay above it, such as a sheet or a development menu. Run snapshot -i and close the overlay before retrying. \(retry)"
    }
    return "The app may have formatted, filtered, or consumed the entry. Inspect the field or resulting screen before retrying. \(retry)"
  }

  /// The refusal of a coordinate `fill` whose point identified no text input, answered before the
  /// focus tap is dispatched so nothing runs. Without an input at the point the synthesized
  /// replacement has no element to bind to, so its clear and its typed text would reach the app-level
  /// first responder and overwrite whatever field currently holds focus.
  private func noTextInputAtPointResponse() -> Response {
    Response(
      ok: false,
      error: ErrorPayload(
        code: RunnerWireErrorCode.noTextInputAtPoint,
        message: "no text input identified at the provided coordinates",
        hint: "A fill replaces the text of the input under its point, so the point must sit inside one — for a ref or selector fill, that point is the centre of the rect it resolved to, which an outer container or a non-input node does not give you. Run snapshot -i, pick the input node itself, and aim at a point inside its rect."
      )
    )
  }

  /// The refusal of a coordinate `fill` whose point the input lookup could not read, answered before
  /// the focus tap so nothing runs. The channel is degraded, so the runner cannot tell whether an
  /// input is there; typing would reach the app-level first responder, which is what #1721 refuses.
  private func textInputProbeUnavailableResponse() -> Response {
    Response(
      ok: false,
      error: ErrorPayload(
        code: RunnerWireErrorCode.textInputProbeUnavailable,
        message: "the runner could not read the text input at the provided coordinates",
        hint: "The accessibility lookup for the point could not answer on the degraded channel, so the runner dispatched nothing and no field changed — this does not mean the point has no input. Retry the fill, or run snapshot -i and fill the input node by ref once its capture reads back."
      )
    )
  }
}
