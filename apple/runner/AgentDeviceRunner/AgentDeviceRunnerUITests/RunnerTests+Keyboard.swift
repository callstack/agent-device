import XCTest
import AgentDeviceSnapshotPresentation

struct RunnerKeyboardPress: Codable {
  let key: String
  let modifiers: [String]

#if os(iOS)
  private static let namedKeys: [String: XCUIKeyboardKey] = [
    "escape": .escape, "tab": .tab, "return": .return, "space": .space,
    "delete": .delete, "forward-delete": .forwardDelete,
    "left": .leftArrow, "right": .rightArrow, "up": .upArrow, "down": .downArrow,
    "home": .home, "end": .end, "page-up": .pageUp, "page-down": .pageDown,
  ]
  private static let modifierFlags: [String: XCUIElement.KeyModifierFlags] = [
    "command": .command, "shift": .shift, "control": .control, "option": .option,
  ]

  var xctestInput: (key: String, modifiers: XCUIElement.KeyModifierFlags)? {
    let resolvedKey: String
    if let namedKey = Self.namedKeys[key] {
      resolvedKey = namedKey.rawValue
    } else if key.utf8.count == 1, let byte = key.utf8.first, (33...126).contains(byte) {
      resolvedKey = key
    } else {
      return nil
    }
    var flags: XCUIElement.KeyModifierFlags = []
    for modifier in modifiers {
      guard let flag = Self.modifierFlags[modifier], flags.insert(flag).inserted else {
        return nil
      }
    }
    return (resolvedKey, flags)
  }
#endif
}

/// Keyboard coverage read from the capture's complete pre-projection root snapshot on iOS XCTest.
/// Visible frames include the input assistant and share the nodes' normalized coordinate space.
/// A complete scan with no on-screen keyboard or assistant establishes absence on the wire.
enum RunnerKeyboardBandFact: Equatable {
  case visible(CGRect)
  case absent
  // A captured keyboard has usable geometry outside the viewport; focus can remain in its field.
  case offscreen
  case unmeasurable(String)

  var allowsFocusedInputRecovery: Bool {
    switch self {
    case .visible, .offscreen: return true
    case .absent, .unmeasurable: return false
    }
  }

  var payload: KeyboardBandFactPayload {
    switch self {
    case .visible(let frame):
      return KeyboardBandFactPayload(
        kind: "visible",
        frame: SnapshotRect(
          x: Double(frame.origin.x),
          y: Double(frame.origin.y),
          width: Double(frame.size.width),
          height: Double(frame.size.height)
        ),
        reason: nil,
        treeBound: true
      )
    case .absent, .offscreen:
      return KeyboardBandFactPayload(kind: "absent", frame: nil, reason: nil, treeBound: true)
    case .unmeasurable(let reason):
      return KeyboardBandFactPayload(kind: "unmeasurable", frame: nil, reason: reason)
    }
  }

  var logKind: String {
    switch self {
    case .visible: return "visible"
    case .absent, .offscreen: return "absent"
    case .unmeasurable: return "unmeasurable"
    }
  }

  var logReason: String {
    switch self {
    case .visible, .absent, .offscreen: return "-"
    case .unmeasurable(let reason): return reason
    }
  }
}

/// The reason codes a capture publishes beside `unmeasurable`. Key behavior travels on these, never
/// on prose: a daemon log line and a `snapshot --json` reader have to agree on what `unmeasurable`
/// meant without parsing a sentence.
enum RunnerKeyboardBandReason {
  /// The keyboard exists and reports no usable box. It is on screen — only its band is unknown, which
  /// is not the same claim as `absent`.
  static let unusableFrame = "keyboard-frame-unusable"
  /// The captured-tree scan did not finish within its slice of the snapshot budget.
  static let queryTimeout = "keyboard-frame-query-timeout"
  /// No slice was left at all, so the read was never dispatched.
  static let budgetExhausted = "capture-plan-budget-exhausted"
}

/// Classifies a complete capture's keyboard observation; failed or timed-out captures never call it.
func runnerKeyboardBandFact(
  exists: Bool,
  frame: CGRect
) -> RunnerKeyboardBandFact {
  guard exists else { return .absent }
  guard SnapshotGeometry.isPositiveFinite(frame) else {
    return .unmeasurable(RunnerKeyboardBandReason.unusableFrame)
  }
  return .visible(frame)
}

private struct KeyboardBandProbeTimeout: Error {}

extension RunnerTests {
  /// The band the visible keyboard owns in the captured tree.
  ///
  /// Returns nil only where there is no iOS keyboard to look for. Every other outcome is stated,
  /// including the ones where looking failed: a missing field would leave the daemon guessing which
  /// tier answered, while a published `unmeasurable` names the reason where the band would have been.
  ///
  /// The tree and keyboard band describe the same capture, even if the live keyboard disappears.
  /// Its own bounded main-thread hop preserves the existing budget and timeout evidence.
  func captureKeyboardBandFact(snapshot: XCUIElementSnapshot, viewport: SnapshotViewport, deadline: Date) -> RunnerKeyboardBandFact? {
#if os(iOS)
    let slice = min(Self.keyboardBandProbeBudget, max(0, deadline.timeIntervalSinceNow))
    guard slice > 0 else {
      NSLog(
        "AGENT_DEVICE_RUNNER_KEYBOARD_BAND_FACT kind=unmeasurable reason=%@ elapsedMs=0",
        RunnerKeyboardBandReason.budgetExhausted
      )
      return .unmeasurable(RunnerKeyboardBandReason.budgetExhausted)
    }
    let startedAt = Date()
    let fact: RunnerKeyboardBandFact
    do {
      fact = try runMainThreadWork(
        "keyboard_band",
        timeout: slice,
        timeoutError: { KeyboardBandProbeTimeout() }
      ) {
        self.keyboardBandFact(snapshot: snapshot, viewport: viewport)
      }
    } catch {
      fact = .unmeasurable(RunnerKeyboardBandReason.queryTimeout)
    }
    NSLog(
      "AGENT_DEVICE_RUNNER_KEYBOARD_BAND_FACT kind=%@ reason=%@ elapsedMs=%d",
      fact.logKind,
      fact.logReason,
      Int(Date().timeIntervalSince(startedAt) * 1000)
    )
    return fact
#else
    return nil
#endif
  }

  @MainActor
  private func keyboardDisplayFrame(viewport: SnapshotViewport) -> CGRect? {
    guard case .reported(_, let interfaceOrientation) = viewport else { return nil }
    let size = requestLitPanel.map { CGSize(width: $0.widthPt, height: $0.heightPt) } ?? commandSoleScreenSize()
    return SurfaceGeometry.panelFrame(nativeSize: size, orientation: interfaceOrientation)
  }

  @MainActor
  private func keyboardBandFact(snapshot: XCUIElementSnapshot, viewport: SnapshotViewport) -> RunnerKeyboardBandFact {
    // A live exists/frame pair can race keyboard dismissal after the tree was captured.
    var pending: [(XCUIElementSnapshot, SnapshotGeometrySpace, String?)] = [(snapshot, .appOrientation, nil)]
    var keyboardFrame = CGRect.null
    var assistantFrame = CGRect.null
    var sawUnusableKeyboard = false
    var sawOffscreenKeyboard = false
    let displayFrame = keyboardDisplayFrame(viewport: viewport)
    while let (node, inheritedSpace, parentType) = pending.popLast() {
      let type = elementTypeName(node.elementType)
      let space = SnapshotGeometrySpace.space(
        reportedType: type,
        parentType: parentType,
        reportedFrame: node.frame,
        inheritedFrom: inheritedSpace,
        viewport: viewport
      )
      pending.append(contentsOf: node.children.map { ($0, space, type) })
      let isKeyboard = node.elementType == .keyboard
      guard isKeyboard || SnapshotKeyboardSurface.isInputAssistant(type: type, identifier: node.identifier) else { continue }
      let frame = space.orientedFrame(of: node.frame)
      guard SnapshotGeometry.isPositiveFinite(node.frame), SnapshotGeometry.isPositiveFinite(frame) else {
        if isKeyboard { sawUnusableKeyboard = true }
        continue
      }
      // A minimized keyboard can still have a full-sized frame just below the display.
      if let bounds = displayFrame, !SnapshotGeometry.isPositiveFinite(frame.intersection(bounds)) {
        if isKeyboard { sawOffscreenKeyboard = true }
        continue
      }
      if isKeyboard {
        keyboardFrame = keyboardFrame.union(frame)
      } else {
        assistantFrame = assistantFrame.union(frame)
      }
    }
    if keyboardFrame.isNull && sawUnusableKeyboard {
      return .unmeasurable(RunnerKeyboardBandReason.unusableFrame)
    }
    if !keyboardFrame.isNull || (sawOffscreenKeyboard && !assistantFrame.isNull) {
      return runnerKeyboardBandFact(exists: true, frame: keyboardFrame.union(assistantFrame))
    }
    return sawOffscreenKeyboard ? .offscreen : .absent
  }
}

extension RunnerTests {
  func isKeyboardVisible(app: XCUIApplication) -> Bool {
    visibleKeyboardFrame(app: app) != nil
  }

  @MainActor
  func keyboardStatus(app: XCUIApplication) -> RunnerKeyboardStatus? {
#if os(iOS)
    var result: RunnerKeyboardStatus?
    let (issues, exception) = holdingRecordedIssues {
      let keyboard = app.keyboards.firstMatch
      guard keyboard.exists else {
        result = .hidden
        return
      }
      guard let snapshot = try? keyboard.snapshot() else { return }
      let displaySize: CGSize?
      let orientation: Int
      if requestLitPanel != nil {
        guard let panel = try? requireRequestLitPanelSurface(app: app) else { return }
        displaySize = panel.geometry.panelNativeSize
        orientation = panel.geometry.orientation
      } else {
        displaySize = soleDisplayPortraitSize()
        orientation = capturedInterfaceOrientation(app: app)
      }
      let keys = observedKeyboardKeys(in: snapshot)
      result = RunnerKeyboardStatus.observed(
        keyboardFrame: snapshot.frame,
        keys: keys,
        nativeDisplaySize: displaySize,
        interfaceOrientation: orientation
      )
    }
    for issue in issues {
      NSLog("AGENT_DEVICE_RUNNER_KEYBOARD_STATUS_ISSUE=%@", issue.compactDescription)
    }
    if let exception { NSLog("AGENT_DEVICE_RUNNER_KEYBOARD_STATUS_EXCEPTION=%@", exception) }
    return issues.isEmpty && exception == nil ? result : nil
#else
    return .hidden
#endif
  }

#if os(iOS)
  private func observedKeyboardKeys(in keyboard: XCUIElementSnapshot) -> [RunnerKeyboardStatus.ObservedKeyboardKey] {
    var keys: [RunnerKeyboardStatus.ObservedKeyboardKey] = []
    var pending = keyboard.children
    while let node = pending.popLast() {
      pending.append(contentsOf: node.children)
      guard node.elementType == .key || node.elementType == .button else { continue }
      keys.append(.init(label: node.label, identifier: node.identifier, frame: node.frame, isKey: node.elementType == .key))
    }
    return keys
  }
#endif

  /// `returnKey` is the Return key the refusing status observed: where Return itself ends the edit,
  /// the hint names `keyboard enter` and what it will do. Dismiss never presses Return (#4644).
  func keyboardDismissRefusal(returnKey: RunnerKeyboardReturnKey?) -> ErrorPayload {
    let dismissal = "Inspect the screen and press the visible Hide Keyboard key or an app control that ends editing. If the app supports interactive dismissal, use gesture pan to drag a finger down from inside its scrollable content and check the keyboard state again."
    return ErrorPayload(
      code: RunnerWireErrorCode.keyboardDismissUnavailable,
      message: "The Apple runner cannot dismiss this keyboard automatically",
      hint: [Self.keyboardReturnEndsEditingHint(returnKey), dismissal].compactMap { $0 }.joined(separator: " ")
    )
  }

  static func keyboardReturnEndsEditingHint(_ returnKey: RunnerKeyboardReturnKey?) -> String? {
    switch returnKey {
    case .search: return "To submit this search, run keyboard enter."
    case .go: return "To submit this field, run keyboard enter (Return is Go)."
    case .done: return "To finish editing, run keyboard enter (Return is Done)."
    case .send: return "keyboard enter would send this message (Return is Send); run it only to send."
    default: return nil
    }
  }

  var keyboardPressUnsupported: Response {
    unsupportedResponse(message: "Hardware key presses require iOS or iPadOS", hint: nil)
  }

  var keyboardPressInvalidArgs: Response {
    Response(ok: false, error: ErrorPayload(
      code: RunnerWireErrorCode.invalidArgs,
      message: "keyboardPress requires a supported key and distinct supported modifiers"
    ))
  }

  var keyboardPressAppUnavailable: Response {
    Response(ok: false, error: ErrorPayload(
      code: RunnerWireErrorCode.keyboardPressAppUnavailable,
      message: "Could not confirm the session app can receive the key",
      hint: "Check for a system prompt and bring the session app to the foreground before retrying."
    ))
  }

  @MainActor
  func executeKeyboardPress(
    command: Command,
    app: XCUIApplication,
    appBundleId: String?
  ) -> Response {
#if os(iOS)
    guard let input = command.keyboardPress?.xctestInput else { return keyboardPressInvalidArgs }
    guard let requestedApp = command.appBundleId?.trimmedNonEmpty,
      requestedApp == appBundleId, app.state == .runningForeground
    else {
      return keyboardPressAppUnavailable
    }
    var verified = false
    withBoundedInteractionIdleTimeoutIfSupported(app, waits: .bothSkipped) {
      // A prompt may appear after the probe. XCTest must not answer it on our behalf.
      withUIInterruptionHandlingDisabledIfSupported(app) {
        let (issues, exception) = holdingRecordedIssues {
          app.typeKey(input.key, modifierFlags: input.modifiers)
        }
        if let exception { NSLog("AGENT_DEVICE_RUNNER_KEYBOARD_PRESS_EXCEPTION=%@", exception) }
        for issue in issues {
          NSLog("AGENT_DEVICE_RUNNER_KEYBOARD_PRESS_ISSUE=%@", issue.compactDescription)
        }
        verified = issues.isEmpty && exception == nil
      }
    }
    guard verified else {
      return Response(ok: false, error: ErrorPayload(
        code: RunnerWireErrorCode.keyboardPressUnverified,
        message: "Could not confirm the key reached the app",
        hint: "Check the app before retrying."
      ))
    }
    return Response(ok: true, data: DataPayload(message: "keyboardPress"))
#else
    return keyboardPressUnsupported
#endif
  }

  var keyboardReturnRefusal: ErrorPayload {
    ErrorPayload(
      code: RunnerWireErrorCode.keyboardReturnUnavailable,
      message: "Could not confirm Return was sent to the focused input",
      hint: "Check the screen before retrying. Focus the intended input before sending Return, or press the app's submit control explicitly."
    )
  }

  func pressKeyboardReturn(app: XCUIApplication) -> Bool {
#if os(tvOS)
    return pressTvRemote(.select)
#elseif os(iOS)
    // XCTest reports absent focus through an issue. Any issue leaves dispatch uncertain,
    // so report failure without invalidating the session the caller needs to observe the app.
    let (issues, exception) = holdingRecordedIssues {
      app.typeText(XCUIKeyboardKey.return.rawValue)
    }
    if let exception { NSLog("AGENT_DEVICE_RUNNER_KEYBOARD_RETURN_EXCEPTION=%@", exception) }
    for issue in issues {
      NSLog("AGENT_DEVICE_RUNNER_KEYBOARD_RETURN_ISSUE=%@", issue.compactDescription)
    }
    return issues.isEmpty && exception == nil
#else
    return false
#endif
  }

  func visibleKeyboardFrame(app: XCUIApplication) -> CGRect? {
#if os(iOS)
    return safely("KEYBOARD_FRAME") {
      let keyboard = app.keyboards.firstMatch
      guard keyboard.exists else { return nil }
      let keyboardFrame = keyboard.frame
      guard !keyboardFrame.isEmpty else { return nil }
      return keyboardFrame
    }
#else
    return nil
#endif
  }
}
