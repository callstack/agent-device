import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
#if !os(iOS)
  @MainActor
  func testKeyboardPressRefusesUnsupportedPlatformsBeforeRequiringAnApp() throws {
    let command = try runnerCommandFixture(
      #"{"command":"keyboardPress","keyboardPress":{"key":"a","modifiers":["command"]}}"#
    )
    XCTAssertEqual(try execute(command: command).error?.code, "UNSUPPORTED_OPERATION")
  }
#else
  func testKeyboardPressMapsOneKeyAndCombinesModifiers() throws {
    let shortcut = try XCTUnwrap(
      RunnerKeyboardPress(key: "z", modifiers: ["command", "shift"]).xctestInput
    )
    XCTAssertEqual(shortcut.key, "z")
    XCTAssertEqual(shortcut.modifiers, [.command, .shift])
    XCTAssertEqual(
      RunnerKeyboardPress(key: "escape", modifiers: []).xctestInput?.key,
      XCUIKeyboardKey.escape.rawValue
    )
    XCTAssertEqual(
      RunnerKeyboardPress(key: "tab", modifiers: []).xctestInput?.key,
      XCUIKeyboardKey.tab.rawValue
    )
  }

  func testKeyboardPressRejectsInvalidRunnerInput() {
    XCTAssertNil(RunnerKeyboardPress(key: "abc", modifiers: []).xctestInput)
    XCTAssertNil(RunnerKeyboardPress(key: "f", modifiers: ["command", "command"]).xctestInput)
    XCTAssertNil(RunnerKeyboardPress(key: "f", modifiers: ["invalid"]).xctestInput)
  }

  @MainActor
  func testKeyboardPressValidatesInputBeforeRequiringAnApp() throws {
    let invalidKey = try runnerCommandFixture(
      #"{"command":"keyboardPress","keyboardPress":{"key":"abc","modifiers":[]}}"#
    )
    let invalidModifiers = try runnerCommandFixture(
      #"{"command":"keyboardPress","keyboardPress":{"key":"f","modifiers":["unknown"]}}"#
    )
    let invalidWithTarget = try runnerCommandFixture(
      #"{"command":"keyboardPress","appBundleId":"com.example.missing","keyboardPress":{"key":"abc","modifiers":[]}}"#
    )
    let valid = try runnerCommandFixture(
      #"{"command":"keyboardPress","keyboardPress":{"key":"f","modifiers":["command"]}}"#
    )
    XCTAssertEqual(try execute(command: invalidKey).error?.code, RunnerWireErrorCode.invalidArgs)
    XCTAssertEqual(try execute(command: invalidModifiers).error?.code, RunnerWireErrorCode.invalidArgs)
    XCTAssertEqual(try execute(command: invalidWithTarget).error?.code, RunnerWireErrorCode.invalidArgs)
    XCTAssertEqual(try execute(command: valid).error?.code, RunnerWireErrorCode.keyboardPressAppUnavailable)
  }

  @MainActor
  func testKeyboardPressRefusesBlockedOrUnreadableSystemPromptsBeforeActivation() throws {
    let press = try runnerCommandFixture(
      #"{"command":"keyboardPress","appBundleId":"com.example.missing","keyboardPress":{"key":"f","modifiers":["command"]}}"#
    )
    defer {
      blockingSystemModalPresenceOverrideForTesting = nil
      modalElementsQueryOverrideForTesting = nil
    }
    blockingSystemModalPresenceOverrideForTesting = true
    XCTAssertEqual(try execute(command: press).error?.code, RunnerWireErrorCode.keyboardPressAppUnavailable)

    blockingSystemModalPresenceOverrideForTesting = nil
    modalElementsQueryOverrideForTesting = {
      NSException(name: .internalInconsistencyException, reason: "unreadable system windows", userInfo: nil).raise()
      return []
    }
    XCTAssertEqual(try execute(command: press).error?.code, RunnerWireErrorCode.keyboardPressAppUnavailable)
  }

  /// Keyboard reads stay application-wide on a lit-panel request, so a failed lit-window walk
  /// cannot turn `keyboard dismiss` into a refusal.
  @MainActor
  func testKeyboardDismissIgnoresAFailedLitPanelWindowWalk() throws {
    try withLitPanelWindow(frame: CGRect(x: 0, y: 0, width: 669, height: 951)) { _ in
      litPanelWindowWalkIssueForTesting = true
      defer { litPanelWindowWalkIssueForTesting = false }
      let command = try runnerCommandFixture(#"{"command":"keyboardDismiss","litPanel":{"displayId":3,"widthPt":669,"heightPt":951}}"#)
      setRequestLitPanel(from: command)
      let response = try executeOnMainPrepared(command: command, activeApp: app)
      XCTAssertTrue(response.ok, String(describing: response.error))
    }
  }

  @MainActor
  func testCapturedKeyboardBandIncludesTheInputAssistantOutsideTheKeyboard() {
    let keyboard = ElementAttributesFixture(.keyboard, CGRect(x: 0, y: 600, width: 390, height: 244))
    let assistant = ElementAttributesFixture(
      .other, CGRect(x: 0, y: 556, width: 390, height: 44), identifier: "SystemInputAssistantView"
    )
    let window = ElementAttributesFixture(.window, CGRect(x: 0, y: 0, width: 390, height: 844), children: [assistant, keyboard])
    let root = ElementAttributesFixture(.application, window.frame, children: [window])

    XCTAssertEqual(
      captureKeyboardBandFact(snapshot: root, viewport: .reported(box: window.frame), deadline: .distantFuture),
      .visible(CGRect(x: 0, y: 556, width: 390, height: 288))
    )
  }

  @MainActor
  func testCapturedKeyboardBandNormalizesKeyboardAndAssistantBeforeCombiningThem() {
    let viewport = CGRect(x: 0, y: 0, width: 874, height: 402)
    let native = CGRect(x: 0, y: 0, width: 402, height: 874)
    let keyboard = ElementAttributesFixture(.keyboard, CGRect(x: 2, y: 75, width: 202, height: 724))
    let keyboardHost = ElementAttributesFixture(.other, native, children: [keyboard])
    let keyboardWindow = ElementAttributesFixture(.window, native, children: [keyboardHost])
    let assistant = ElementAttributesFixture(
      .other, CGRect(x: 75, y: 154, width: 724, height: 44), identifier: "SystemInputAssistantView"
    )
    let assistantHost = ElementAttributesFixture(.other, viewport, children: [assistant])
    let assistantWindow = ElementAttributesFixture(.window, viewport, children: [assistantHost])
    let root = ElementAttributesFixture(.application, viewport, children: [keyboardWindow, assistantWindow])

    XCTAssertEqual(
      captureKeyboardBandOnDisplay(
        snapshot: root, window: viewport, displaySize: native.size,
        orientation: RunnerInterfaceOrientation.landscapeRight
      ),
      .visible(CGRect(x: 75, y: 154, width: 724, height: 246))
    )
  }

  @MainActor
  func testCapturedKeyboardBandRejectsInvalidNativeGeometryBeforeRotation() {
    let viewport = CGRect(x: 0, y: 0, width: 874, height: 402)
    let native = CGRect(x: 0, y: 0, width: 402, height: 874)
    let invalid = CGRect(x: 2, y: 75, width: -202, height: 724)
    let badKeyboard = ElementAttributesFixture(.keyboard, invalid)
    let host = ElementAttributesFixture(.other, native, children: [badKeyboard])
    let window = ElementAttributesFixture(.window, native, children: [host])
    let root = ElementAttributesFixture(.application, viewport, children: [window])
    XCTAssertEqual(
      captureKeyboardBandOnDisplay(
        snapshot: root, window: viewport, displaySize: native.size,
        orientation: RunnerInterfaceOrientation.landscapeRight
      ),
      .unmeasurable(RunnerKeyboardBandReason.unusableFrame)
    )

    let keyboard = ElementAttributesFixture(.keyboard, CGRect(x: 2, y: 75, width: 202, height: 724))
    let badAssistant = ElementAttributesFixture(.other, invalid, identifier: "SystemInputAssistantView")
    let validHost = ElementAttributesFixture(.other, native, children: [keyboard, badAssistant])
    let validWindow = ElementAttributesFixture(.window, native, children: [validHost])
    let validRoot = ElementAttributesFixture(.application, viewport, children: [validWindow])
    XCTAssertEqual(
      captureKeyboardBandOnDisplay(
        snapshot: validRoot, window: viewport, displaySize: native.size,
        orientation: RunnerInterfaceOrientation.landscapeRight
      ),
      .visible(CGRect(x: 75, y: 198, width: 724, height: 202))
    )
  }

  @MainActor
  func testCapturedKeyboardBandRequiresAKeyboardAndPreservesGeometryValidation() {
    let frame = CGRect(x: 0, y: 0, width: 390, height: 844)
    let assistant = ElementAttributesFixture(
      .other, CGRect(x: 0, y: 556, width: 390, height: 44), identifier: "SystemInputAssistantView"
    )
    XCTAssertEqual(
      captureKeyboardBandFact(snapshot: ElementAttributesFixture(.application, frame, children: [assistant]), viewport: .reported(box: frame), deadline: .distantFuture),
      .absent
    )
    let keyboard = ElementAttributesFixture(.keyboard, CGRect(x: 0, y: 600, width: 390, height: 244))
    let unrelated = ElementAttributesFixture(.button, CGRect(x: 0, y: 100, width: 390, height: 44), identifier: "SystemInputAssistantView")
    XCTAssertEqual(
      captureKeyboardBandFact(snapshot: ElementAttributesFixture(.application, frame, children: [unrelated, keyboard]), viewport: .reported(box: frame), deadline: .distantFuture),
      .visible(keyboard.frame)
    )
    let invalid = ElementAttributesFixture(.keyboard, .zero)
    XCTAssertEqual(
      captureKeyboardBandFact(snapshot: ElementAttributesFixture(.application, frame, children: [invalid]), viewport: .reported(box: frame), deadline: .distantFuture),
      .unmeasurable(RunnerKeyboardBandReason.unusableFrame)
    )
    XCTAssertEqual(
      captureKeyboardBandFact(snapshot: ElementAttributesFixture(.application, frame, children: [invalid, assistant]), viewport: .reported(box: frame), deadline: .distantFuture),
      .unmeasurable(RunnerKeyboardBandReason.unusableFrame)
    )
  }

  @MainActor
  func testCapturedKeyboardBandExcludesAKeyboardBelowTheDisplay() {
    let viewport = CGRect(x: 0, y: 0, width: 393, height: 852)
    let keyboard = ElementAttributesFixture(.keyboard, CGRect(x: 0, y: 852, width: 393, height: 270))
    let root = ElementAttributesFixture(.application, viewport, children: [keyboard])

    let fact = captureKeyboardBandOnDisplay(snapshot: root, window: viewport)
    XCTAssertEqual(fact, .offscreen)
    XCTAssertEqual(fact?.payload.kind, "absent")
    XCTAssertEqual(fact?.allowsFocusedInputRecovery, true)
    XCTAssertEqual(
      captureKeyboardBandFact(snapshot: root, viewport: .reported(box: viewport), deadline: .distantFuture),
      .visible(keyboard.frame)
    )
    XCTAssertEqual(
      captureKeyboardBandFact(snapshot: root, viewport: .missing(reason: .notProvided), deadline: .distantFuture),
      .visible(keyboard.frame)
    )
  }

  @MainActor
  func testCapturedKeyboardBandKeepsVisibleAssistantWhenKeyboardIsOffscreen() {
    let viewport = CGRect(x: 0, y: 0, width: 393, height: 852)
    let keyboard = ElementAttributesFixture(.keyboard, CGRect(x: 0, y: 852, width: 393, height: 270))
    let assistant = ElementAttributesFixture(
      .other, CGRect(x: 0, y: 808, width: 393, height: 44), identifier: "SystemInputAssistantView"
    )
    for children in [[keyboard, assistant], [assistant, keyboard]] {
      let root = ElementAttributesFixture(.application, viewport, children: children)
      XCTAssertEqual(
        captureKeyboardBandOnDisplay(snapshot: root, window: viewport),
        .visible(assistant.frame)
      )
    }
  }

  @MainActor
  func testCapturedKeyboardBandKeepsTheFullPartlyVisibleFrameAndIgnoresAnOffscreenAssistant() {
    let viewport = CGRect(x: 0, y: 0, width: 393, height: 852)
    let keyboard = ElementAttributesFixture(.keyboard, CGRect(x: 0, y: 800, width: 393, height: 270))
    let assistant = ElementAttributesFixture(
      .other, CGRect(x: 0, y: -44, width: 393, height: 44), identifier: "SystemInputAssistantView"
    )
    let root = ElementAttributesFixture(.application, viewport, children: [keyboard, assistant])
    XCTAssertEqual(
      captureKeyboardBandOnDisplay(snapshot: root, window: viewport),
      .visible(keyboard.frame)
    )
  }

  @MainActor
  func testCapturedKeyboardBandIgnoresStaleKeyboardFramesWhenAnotherWindowIsUsable() {
    let viewport = CGRect(x: 0, y: 0, width: 390, height: 844)
    let frame = CGRect(x: 0, y: 600, width: 390, height: 244)
    let usable = ElementAttributesFixture(.window, viewport, children: [ElementAttributesFixture(.keyboard, frame)])
    for staleFrame in [CGRect.zero, frame.offsetBy(dx: 0, dy: frame.height)] {
      let stale = ElementAttributesFixture(.window, viewport, children: [ElementAttributesFixture(.keyboard, staleFrame)])
      for windows in [[usable, stale], [stale, usable]] {
        let root = ElementAttributesFixture(.application, viewport, children: windows)
        XCTAssertEqual(
          captureKeyboardBandOnDisplay(snapshot: root, window: viewport),
          .visible(frame)
        )
      }
    }
  }

  @MainActor
  func testCapturedKeyboardBandKeepsAKeyboardBelowAPlacedWindow() {
    let window = CGRect(x: 224, y: 207, width: 386, height: 682)
    let keyboard = ElementAttributesFixture(.keyboard, CGRect(x: 0, y: 925, width: 834, height: 282))
    let root = ElementAttributesFixture(.application, window, children: [keyboard])
    XCTAssertEqual(
      captureKeyboardBandOnDisplay(snapshot: root, window: window, displaySize: CGSize(width: 834, height: 1210)),
      .visible(keyboard.frame)
    )
  }

  @MainActor
  private func captureKeyboardBandOnDisplay(
    snapshot: XCUIElementSnapshot,
    window: CGRect,
    displaySize: CGSize? = nil,
    orientation: Int = RunnerInterfaceOrientation.portrait
  ) -> RunnerKeyboardBandFact? {
    let cached = mainOwned.soleDisplayPortraitSize
    defer { mainOwned.soleDisplayPortraitSize = cached }
    mainOwned.soleDisplayPortraitSize = displaySize ?? window.size
    return captureKeyboardBandFact(
      snapshot: snapshot,
      viewport: .reported(box: window, interfaceOrientation: orientation),
      deadline: .distantFuture
    )
  }

  @MainActor
  func testCapturedKeyboardBandUnionsUsableKeyboardFramesAcrossWindows() {
    let viewport = CGRect(x: 0, y: 0, width: 390, height: 844)
    let windows = [CGRect(x: 0, y: 600, width: 195, height: 244), CGRect(x: 195, y: 580, width: 195, height: 264)]
      .map { ElementAttributesFixture(.window, viewport, children: [ElementAttributesFixture(.keyboard, $0)]) }
    let root = ElementAttributesFixture(.application, viewport, children: windows)
    XCTAssertEqual(
      captureKeyboardBandFact(snapshot: root, viewport: .reported(box: viewport), deadline: .distantFuture),
      .visible(CGRect(x: 0, y: 580, width: 390, height: 264))
    )
  }

#endif

  func testKeyboardBandFactPublishesAbsenceWhenTheCompleteCaptureHasNoKeyboard() {
    let fact = runnerKeyboardBandFact(exists: false, frame: .zero)
    XCTAssertEqual(fact, .absent)
    XCTAssertEqual(fact.payload.kind, "absent")
    XCTAssertNil(fact.payload.frame)
    XCTAssertNil(fact.payload.reason)
    XCTAssertEqual(fact.payload.treeBound, true)
  }

  func testKeyboardBandFactPublishesTheMeasuredBandInAppOrientationSpace() {
    // The landscape band measured on iPhone 17 Pro (iOS 26.2) after #2653: full width across the
    // bottom of a 402 pt-tall app, which is what the tree reported as a strip down the left edge.
    let frame = CGRect(x: 0, y: 198, width: 874, height: 204)
    let fact = runnerKeyboardBandFact(exists: true, frame: frame)
    XCTAssertEqual(fact, .visible(frame))
    let payload = fact.payload
    XCTAssertEqual(payload.kind, "visible")
    XCTAssertEqual(payload.frame, SnapshotRect(x: 0, y: 198, width: 874, height: 204))
    XCTAssertNil(payload.reason)
    XCTAssertEqual(payload.treeBound, true)
  }

  func testKeyboardBandFactRefusesUnusableGeometryInsteadOfClaimingAbsence() {
    let nan = CGFloat(Double.nan)
    let infinite = CGFloat.infinity
    let unusable: [CGRect] = [
      .zero,
      .infinite,
      CGRect(x: CGFloat.greatestFiniteMagnitude, y: 198, width: CGFloat.greatestFiniteMagnitude, height: 204),
      CGRect(x: 0, y: 198, width: 0, height: 204),
      CGRect(x: 0, y: 198, width: 874, height: -1),
      CGRect(x: 0, y: 198, width: -874, height: 204),
      CGRect(x: 0, y: nan, width: 874, height: 204),
      CGRect(x: 0, y: 198, width: nan, height: 204),
      CGRect(x: infinite, y: 198, width: 874, height: 204)
    ]
    for frame in unusable {
      let fact = runnerKeyboardBandFact(exists: true, frame: frame)
      XCTAssertEqual(
        fact,
        .unmeasurable(RunnerKeyboardBandReason.unusableFrame),
        "expected \(frame) to be refused as a band"
      )
    }
  }

  func testKeyboardBandFactPayloadRoundTripsThroughTheWireShape() throws {
    let cases: [RunnerKeyboardBandFact] = [
      .visible(CGRect(x: 0, y: 583, width: 402, height: 291)),
      .absent,
      .offscreen,
      .unmeasurable(RunnerKeyboardBandReason.queryTimeout)
    ]
    for fact in cases {
      let data = try JSONEncoder().encode(fact.payload)
      // `encodeIfPresent` for the optional fields: a fact carries its own evidence and nothing
      // else, so the daemon never has to distinguish a null from an absent key.
      let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
      switch fact {
      case .visible:
        XCTAssertNil(object["reason"])
        XCTAssertNotNil(object["frame"])
        XCTAssertEqual(object["treeBound"] as? Bool, true)
      case .absent, .offscreen:
        XCTAssertEqual(object["kind"] as? String, "absent")
        XCTAssertNil(object["frame"])
        XCTAssertNil(object["reason"])
        XCTAssertEqual(object["treeBound"] as? Bool, true)
      case .unmeasurable:
        XCTAssertNil(object["frame"])
        XCTAssertNotNil(object["reason"])
        XCTAssertNil(object["treeBound"])
      }
      XCTAssertEqual(try JSONDecoder().decode(KeyboardBandFactPayload.self, from: data), fact.payload)
    }
  }

#if os(iOS)
  @MainActor
  func testKeyboardReturnWithNothingFocusedLeavesTheSoleTextInputAlone() throws {
    app.launchArguments = [
      "--agent-device-text-entry-regression",
      "--agent-device-text-entry-soft-keyboard",
      "--agent-device-text-entry-submit-clears",
      "--agent-device-text-entry-long-prefill",
    ]
    let (response, recordedFailures) = try keyboardReturnOnLaunchedFixture(
      waitingForTextInput: "agent-device-hardware-keyboard-input"
    )
    let field = app.textFields["agent-device-hardware-keyboard-input"]

    XCTAssertEqual(textEntryInputCount(), 1)
    XCTAssertEqual(recordedFailures, 0)
    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.keyboardReturnUnavailable)
    XCTAssertFalse(response.ok)
    XCTAssertFalse((field.value as? String ?? "").isEmpty)
    XCTAssertFalse(isKeyboardVisible(app: app))
  }

  @MainActor
  func testKeyboardReturnWithNothingFocusedAndNoTextInputFailsWithoutInvalidatingTheRunnerSession() throws {
    app.launchArguments = []
    let (response, recordedFailures) = try keyboardReturnOnLaunchedFixture()

    XCTAssertEqual(textEntryInputCount(), 0)
    XCTAssertEqual(recordedFailures, 0)
    // The refusal names itself, so the host publishes its `details.reason`; the host still reports the
    // command's own `UNSUPPORTED_OPERATION` for the caller.
    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.keyboardReturnUnavailable)
    XCTAssertNotNil(response.error?.hint)
  }

  @MainActor
  private func keyboardReturnOnLaunchedFixture(
    waitingForTextInput identifier: String? = nil
  ) throws -> (response: Response, recordedFailures: Int) {
    app.launch()
    addTeardownBlock { @MainActor in
      self.invalidateCachedTarget(reason: "unit_test_cleanup")
      self.app.terminate()
    }
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: appExistenceTimeout))
    if let identifier {
      XCTAssertTrue(app.textFields[identifier].waitForFixtureExistence(timeout: appExistenceTimeout))
    }
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    let failures = currentXCTestFailureCount()
    let command = try runnerCommandFixture(
      #"{"appBundleId":"com.callstack.agentdevice.runner","command":"keyboardReturn","commandId":"return-unfocused"}"#
    )
    let response = try execute(command: command)
    return (response, currentXCTestFailureCount() - failures)
  }

  private func textEntryInputCount() -> Int {
    app.textFields.count + app.secureTextFields.count + app.searchFields.count + app.textViews.count
  }

  @MainActor
  func testKeyboardEnterSendsOneReturnToAFocusedWebViewInput() throws {
    app.launchArguments = ["--agent-device-keyboard-webview"]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let field = app.webViews.textFields["Web Search"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    field.tap()
    let command = try runnerCommandFixture(#"{"command":"keyboardReturn","commandId":"return-webview-input"}"#)
    let response = try executeOnMainPrepared(command: command, activeApp: app)

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertTrue(app.webViews.staticTexts["Return 1"].waitForFixtureExistence(timeout: appExistenceTimeout))
  }

  static let keyboardBusyBackstop: TimeInterval = 20

  @MainActor
  func testKeyboardPressSendsShortcutWhileTheAppIsBusy() throws {
    try withBusyKeyboardField {
      let bundleId = try XCTUnwrap(mainOwned.bundleId)
      let command = try runnerCommandFixture(
        #"{"command":"keyboardPress","appBundleId":"\#(bundleId)","keyboardPress":{"key":"a","modifiers":["shift"]}}"#
      )
      let start = ProcessInfo.processInfo.systemUptime
      let response = try execute(command: command)
      XCTAssertTrue(response.ok, String(describing: response.error))
      XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - start, Self.keyboardBusyBackstop / 2)
      let field = app.textFields["agent-device-keyboard-busy-input"]
      XCTAssertEqual(field.value as? String, "A")
    }
  }

  @MainActor
  func testKeyboardEnterPressesReturnWhileTheAppIsBusy() throws {
    try withBusyKeyboardField {
      let command = try runnerCommandFixture(#"{"command":"keyboardReturn","commandId":"return-busy"}"#)
      let response = try execute(command: command)

      XCTAssertTrue(response.ok, String(describing: response.error))
      XCTAssertEqual(response.data?.visible, false)
      let answer = app.staticTexts["agent-device-keyboard-busy-answer"].label
      XCTAssertEqual(answer, "Return while busy")
      NSLog("AGENT_DEVICE_KEYBOARD_BUSY command=enter response.ok=%@ visible=%@ answer=%@", response.ok ? "true" : "false", String(describing: response.data?.visible), answer)
    }
  }

  @MainActor
  func testKeyboardDismissDoesNotPressAnAdjacentAppButton() throws {
    try withDoneReturnField(variant: "adjacent-app-button") { answer in
      let button = app.buttons["agent-device-adjacent-done"]
      XCTAssertTrue(button.isHittable)
      let response = try execute(
        command: try runnerCommandFixture(#"{"command":"keyboardDismiss","commandId":"dismiss-adjacent-app-button"}"#)
      )

      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.keyboardDismissUnavailable)
      XCTAssertEqual(answer.label, "Unanswered")
      XCTAssertTrue(isKeyboardVisible(app: app))

      button.tap()
      XCTAssertEqual(answer.label, "Screen")
    }
  }

  @MainActor
  func testKeyboardDismissDoesNotPressTheAccessoryOrReturnKey() throws {
    try withDoneReturnField(variant: "accessory") { answer in
      let response = try execute(
        command: try runnerCommandFixture(#"{"command":"keyboardDismiss","commandId":"dismiss-done-accessory"}"#)
      )

      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.keyboardDismissUnavailable)
      XCTAssertEqual(answer.label, "Unanswered")
      XCTAssertTrue(isKeyboardVisible(app: app))
    }
  }

  @MainActor
  func testKeyboardStatusReadsTheFocusedReturnInLandscape() throws {
    let originalOrientation = XCUIDevice.shared.orientation
    defer { XCUIDevice.shared.orientation = originalOrientation }
    try withDoneReturnField { _ in
      XCUIDevice.shared.orientation = .landscapeLeft
      app.textFields["agent-device-keyboard-done-return-input"].tap()
      let viewport = try onScreenWindowFrame(app: app)
      XCTAssertGreaterThan(viewport.width, viewport.height)
      XCTAssertEqual(keyboardStatus(app: app)?.returnKey, "done")
    }
  }

  @MainActor
  func testExplicitGestureViewportIncludesTheKeyboard() throws {
    try withDoneReturnField { _ in
      let window = try onScreenWindowFrame(app: app)
      XCTAssertEqual(try gestureViewportFrame(app: app, includesKeyboard: true), window)
      XCTAssertLessThan(try gestureViewportFrame(app: app).height, window.height)
    }
  }

  @MainActor
  private func withDoneReturnField(variant: String? = nil, _ body: (XCUIElement) throws -> Void) throws {
    app.launchArguments = ["--agent-device-keyboard-done-return"] + (variant.map { [$0] } ?? [])
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let field = app.textFields["agent-device-keyboard-done-return-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    field.tap()
    let keyboardDeadline = Date().addingTimeInterval(5)
    while keyboardStatus(app: app)?.visible != true && Date() < keyboardDeadline {
      sleepFor(0.2)
    }
    XCTAssertEqual(keyboardStatus(app: app)?.visible, true, "The fixture requires a visible software keyboard")
    let answer = app.staticTexts["agent-device-keyboard-done-return-answer"]
    XCTAssertEqual(answer.label, "Unanswered")
    try body(answer)
  }

  @MainActor
  private func withBusyKeyboardField(_ body: () throws -> Void) throws {
    app.launchArguments = ["--agent-device-keyboard-busy", String(Self.keyboardBusyBackstop)]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let field = app.textFields["agent-device-keyboard-busy-input"]
    XCTAssertTrue(field.waitForFixtureExistence(timeout: appExistenceTimeout))
    mainOwned.app = app
    mainOwned.bundleId = try XCTUnwrap(app.value(forKey: "bundleID") as? String)
    mainOwned.processIdentifier = try XCTUnwrap(Self.processIdentifier(of: app))
    // Focus starts the busy animation, so this tap must not wait for the app to idle either.
    withBoundedInteractionIdleTimeoutIfSupported(app, waits: .bothSkipped) { field.tap() }
    let keyboardDeadline = Date().addingTimeInterval(5)
    while !isKeyboardVisible(app: app) && Date() < keyboardDeadline {
      sleepFor(0.2)
    }
    XCTAssertTrue(
      isKeyboardVisible(app: app),
      "Enable the simulator software keyboard before running the busy keyboard tests; see apple/runner/README.md"
    )
    XCTAssertEqual(app.staticTexts["agent-device-keyboard-busy-answer"].label, "Unanswered")
    try body()
  }
#endif
}
#endif
