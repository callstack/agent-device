import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
import ObjectiveC.runtime

#if targetEnvironment(simulator)
extension RunnerTests {
  static let stubbedSimulatorHIDTapFailure = "simulator HID tap stubbed out by the test"

  /// Replaces `RunnerSimulatorTouch.prepare` until the returned closure runs. `replacement` gets the
  /// application, the resolved window, the routed-screen and failure out-parameters, and the original
  /// preparation.
  func replaceSimulatorTouchPreparation(
    _ replacement: @escaping (
      _ application: AnyObject,
      _ resolvedWindow: AnyObject?,
      _ screen: AutoreleasingUnsafeMutablePointer<AnyObject?>?,
      _ failure: AutoreleasingUnsafeMutablePointer<NSString?>,
      _ original: () -> AnyObject?
    ) -> AnyObject?
  ) throws -> () -> Void {
    let selector = NSSelectorFromString("prepareWithApplication:resolvedWindow:screen:failure:")
    let method = try XCTUnwrap(class_getClassMethod(RunnerSimulatorTouch.self, selector))
    let original = method_getImplementation(method)
    typealias Prepare = @convention(c) (
      AnyObject, Selector, AnyObject, AnyObject?, AutoreleasingUnsafeMutablePointer<AnyObject?>?,
      AutoreleasingUnsafeMutablePointer<NSString?>
    ) -> AnyObject?
    let stub = imp_implementationWithBlock({ (
      target: AnyObject, application: AnyObject, window: AnyObject?,
      screen: AutoreleasingUnsafeMutablePointer<AnyObject?>?,
      failure: AutoreleasingUnsafeMutablePointer<NSString?>
    ) -> AnyObject? in
      replacement(application, window, screen, failure) {
        unsafeBitCast(original, to: Prepare.self)(target, selector, application, window, screen, failure)
      }
    } as @convention(block) (
      AnyObject, AnyObject, AnyObject?, AutoreleasingUnsafeMutablePointer<AnyObject?>?,
      AutoreleasingUnsafeMutablePointer<NSString?>
    ) -> AnyObject?)
    method_setImplementation(method, stub)
    return {
      method_setImplementation(method, original)
      imp_removeBlock(stub)
    }
  }

  /// Makes every simulator tap's HID contact fail to prepare until the returned closure runs.
  func makeSimulatorHIDTapUnavailable() throws -> () -> Void {
    try replaceSimulatorTouchPreparation { _, _, _, failure, _ in
      failure.pointee = Self.stubbedSimulatorHIDTapFailure as NSString
      return nil
    }
  }

  /// Makes every simulator tap prepare a touch whose contact never goes down until the returned
  /// closure runs.
  func makeSimulatorHIDContactNeverDown() throws -> () -> Void {
    try replaceSimulatorTouchPreparation { _, _, _, _, _ in RunnerNeverDownTouch() }
  }
}

/// A screen the runtime answers with fixed pixel bounds and scale, as `XCUIScreen` does.
final class SizedScreenFixture: NSObject {
  private let bounds: CGRect
  private let screenScale: CGFloat
  init(widthPx: CGFloat, heightPx: CGFloat, scale: CGFloat) {
    self.bounds = CGRect(x: 0, y: 0, width: widthPx, height: heightPx)
    self.screenScale = scale
  }

  override func value(forKey key: String) -> Any? {
    switch key {
    case "bounds": return NSValue(cgRect: bounds)
    case "scale": return NSNumber(value: Double(screenScale))
    default: return super.value(forKey: key)
    }
  }
}

/// Answers a prepared touch's contact as one that reached the device, and records the point and the
/// screen size the runner normalized it against.
final class RunnerRecordedHIDTouch: RunnerSimulatorTouchDouble {
  static var taps: [(point: CGPoint, screenSize: CGSize)] = []

  override func contact(
    at point: CGPoint, screenSize: CGSize, touchDown: UnsafeMutablePointer<ObjCBool>
  ) -> NSString? {
    touchDown.pointee = true
    Self.taps.append((point, screenSize))
    return nil
  }
}

/// Answers `RunnerSimulatorTouch.dispatchTap` as a contact that failed before its touch-down. The
/// runner sends it the same message, so it stands in for a prepared touch.
final class RunnerNeverDownTouch: RunnerSimulatorTouchDouble {
  override func tap(at point: CGPoint, touchDown: UnsafeMutablePointer<ObjCBool>) -> NSString? {
    touchDown.pointee = false
    return RunnerTests.stubbedSimulatorHIDTapFailure as NSString
  }
}
#endif
#endif

extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
  @MainActor
  func testAlertAcceptDoesNotActivateAReplacementWithASharedButton() throws {
    try assertReplacementAlertUntouched(action: "accept", arguments: [], confirmed: true)
  }

  @MainActor
  func testAlertDismissDoesNotActivateAReplacementWithTheSameTitle() throws {
    try assertReplacementAlertUntouched(action: "dismiss", arguments: ["--agent-device-alert-same-title"], confirmed: true)
  }

  @MainActor
  func testAlertCannotProveAnIdenticalReplacementAndDoesNotActivateIt() throws {
    try assertReplacementAlertUntouched(
      action: "accept",
      arguments: ["--agent-device-alert-same-title", "--agent-device-alert-same-body"],
      confirmed: false
    )
  }

  @MainActor
  func testAlertDeadlineBeforeActivationLeavesTheOriginalUntouched() throws {
    defer { tearDownReplacementAlert() }
    let alert = try launchReplacementAlert()
    let response = try handleAlert(alert, action: "accept", deadline: .distantPast)
    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertNotActivated)
    XCTAssertTrue(app.alerts.firstMatch.exists)
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 0; replacement actions: 0")
  }

  @MainActor
  func testAlertHittableProbeCompletingAfterDeadlineLeavesTheOriginalUntouched() throws {
    app.launchArguments = ["--agent-device-alert-replacement-regression"]
    app.launch()
    defer {
      alertButtonHittabilityProbeOverrideForTesting = nil
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    XCTAssertTrue(app.alerts.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    let alert = try resolveAlertBeforeTheCommand()
    alertButtonHittabilityProbeOverrideForTesting = { probeDeadline in
      while Date() < probeDeadline {
        Thread.sleep(forTimeInterval: min(0.02, max(0, probeDeadline.timeIntervalSinceNow)))
      }
      return true
    }
    let response = try handleAlert(alert, action: "accept", deadline: Date().addingTimeInterval(1))
    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertNotActivated)
    XCTAssertTrue(app.alerts.firstMatch.exists)
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 0; replacement actions: 0")
  }

  @MainActor
  func testAlertResponsesSeparateNotActivatedAndActivatedOutcomes() {
    let deadline = alertNotActivatedResponse(cause: "exhausted its deadline", action: "accept")
    XCTAssertEqual(deadline.error?.code, RunnerWireErrorCode.alertNotActivated)
    XCTAssertEqual(deadline.error?.message, "alert accept exhausted its deadline")
    XCTAssertEqual(deadline.error?.hint, RunnerTests.alertNoButtonActivatedHint)
    let presentation = alertNotActivatedResponse(
      cause: "could not read the alert presentation", action: "dismiss"
    )
    XCTAssertEqual(presentation.error?.code, RunnerWireErrorCode.alertNotActivated)
    XCTAssertEqual(presentation.error?.message, "alert dismiss could not read the alert presentation")
    let refusal = ErrorPayload(
      message: "alert accept is supported on tvOS only when the requested element is focused",
      hint: "Move focus to the target element first, then retry."
    )
    let unsupported = alertNotActivatedResponse(cause: "unused", action: "accept", refusal: refusal)
    XCTAssertEqual(unsupported.error?.code, RunnerWireErrorCode.alertNotActivated)
    XCTAssertEqual(unsupported.error?.message, refusal.message)
    XCTAssertEqual(unsupported.error?.hint, refusal.hint)
    let activatedTimeout = alertVerificationResponse(.timedOut, action: "accept")
    XCTAssertEqual(activatedTimeout.error?.code, RunnerWireErrorCode.alertDeadlineExceeded)
    XCTAssertEqual(activatedTimeout.error?.alertButtonActivated, true)
    let activatedPresentation = alertVerificationResponse(.unconfirmed, action: "dismiss")
    XCTAssertEqual(activatedPresentation.error?.code, RunnerWireErrorCode.alertConfirmationUnavailable)
    XCTAssertEqual(activatedPresentation.error?.alertButtonActivated, true)
  }

  @MainActor
  func testAlertActivationAfterDeadlineDoesNotTapTheOriginal() throws {
    defer { tearDownReplacementAlert() }
    let alert = try launchReplacementAlert()
    let button = try XCTUnwrap(alert.actions.first { $0.label == "OK" })
    let frame = button.frame

    let outcome = try activateAlertButton(alert, button: button, action: "accept", frame: frame, deadline: .distantPast)

    XCTAssertNil(outcome, "an expired command must not synthesize a tap")
    XCTAssertNil(try activateAlertButton(alert, button: button, action: "accept", frame: .zero, deadline: .distantFuture))
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 0; replacement actions: 0")
  }

  /// A selection that no longer holds at the handoff to the event sends nothing.
  @MainActor
  func testAlertActivationSendsNothingWhenTheSelectionChangedAtHandoff() throws {
    defer { tearDownReplacementAlert() }
    let alert = try launchReplacementAlert()
    let button = try XCTUnwrap(alert.actions.first { $0.label == "OK" })

    XCTAssertThrowsError(
      try activateAlertButton(
        alert, button: button, action: "accept", frame: button.frame, deadline: .distantFuture,
        selectionIsCurrent: { false }
      )
    ) { XCTAssertTrue($0 is AlertChangedBeforeTap, String(describing: $0)) }
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 0; replacement actions: 0")
  }

  @MainActor
  func testAlertActivationRefusesAnUnreadableHostWindowWithoutTapping() throws {
    defer { tearDownReplacementAlert() }
    let resolved = try launchReplacementAlert()
    let alert = RunnerAlert(
      root: resolved.root,
      ownerApp: resolved.ownerApp,
      actions: resolved.actions,
      source: resolved.source,
      window: app.windows.matching(identifier: "agent-device-missing-window").firstMatch
    )
    let button = try XCTUnwrap(alert.actions.first { $0.label == "OK" })

    let frame = button.frame
    let options = XCTExpectedFailure.Options()
    options.issueMatcher = { $0.compactDescription.contains("agent-device-missing-window") }
    var outcome: RunnerInteractionOutcome?
    try XCTExpectFailure("The unreadable window is the condition under test", options: options) {
      outcome = try activateAlertButton(alert, button: button, action: "accept", frame: frame, deadline: .distantFuture)
    }

    guard case .unsupported? = outcome else {
      return XCTFail("an unreadable host window must refuse the tap, got \(String(describing: outcome))")
    }
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 0; replacement actions: 0")
  }

#if targetEnvironment(simulator)
  /// The deadline passes while the simulator tap prepares its HID contact, so no contact goes down.
  @MainActor
  func testAlertDeadlineDuringTapPreparationLeavesTheOriginalUntouched() throws {
    defer { tearDownReplacementAlert() }
    let alert = try launchReplacementAlert()
    let button = try XCTUnwrap(alert.actions.first { $0.label == "OK" })
    let frame = button.frame
    let deadline = Date().addingTimeInterval(2)
    var prepared = false
    let restore = try replaceSimulatorTouchPreparation { _, _, _, _, original in
      prepared = true
      Thread.sleep(until: deadline)
      return original()
    }
    defer { restore() }

    let outcome = try activateAlertButton(alert, button: button, action: "accept", frame: frame, deadline: deadline)

    XCTAssertTrue(prepared, "the tap must reach its HID preparation before the deadline")
    XCTAssertNil(outcome)
    XCTAssertTrue(app.alerts.firstMatch.exists)
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 0; replacement actions: 0")
  }

  /// A simulator tap whose HID contact cannot be prepared refuses the alert action and taps nothing.
  @MainActor
  func testAlertActivationRefusesWhenTheSimulatorHIDTapCannotBePrepared() throws {
    defer { tearDownReplacementAlert() }
    let alert = try launchReplacementAlert()
    let button = try XCTUnwrap(alert.actions.first { $0.label == "OK" })
    let frame = button.frame
    let restore = try makeSimulatorHIDTapUnavailable()
    defer { restore() }

    let outcome = try activateAlertButton(alert, button: button, action: "accept", frame: frame, deadline: .distantFuture)

    let refusal = Self.simulatorHIDTapRefusal(reason: Self.stubbedSimulatorHIDTapFailure)
    guard case .unsupported(let message, let hint)? = outcome else {
      return XCTFail("an unprepared HID tap must refuse, got \(String(describing: outcome))")
    }
    XCTAssertEqual(message, refusal.message)
    XCTAssertEqual(hint, refusal.hint)
    XCTAssertTrue(app.alerts.firstMatch.exists)
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 0; replacement actions: 0")
  }

  /// An activation refused before its tap reports ALERT_NOT_ACTIVATED with the refusal's message and hint.
  @MainActor
  func testAlertActivationUnsupportedReportsNotActivated() throws {
    defer { tearDownReplacementAlert() }
    let alert = try launchReplacementAlert()
    let restore = try makeSimulatorHIDTapUnavailable()
    defer { restore() }

    let response = try handleAlert(
      alert, action: "accept", deadline: Date().addingTimeInterval(RunnerTests.alertActivationDeadline)
    )

    let refusal = Self.simulatorHIDTapRefusal(reason: Self.stubbedSimulatorHIDTapFailure)
    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertNotActivated)
    XCTAssertEqual(response.error?.message, refusal.message)
    XCTAssertEqual(response.error?.hint, refusal.hint)
    XCTAssertTrue(app.alerts.firstMatch.exists)
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 0; replacement actions: 0")
  }
#endif

  @MainActor
  func testAlertActivationIgnoresAnAppThatNeverSettlesBeforeTheDeadline() throws {
    app.launchArguments = [
      "--agent-device-alert-replacement-regression",
      "--agent-device-alert-activation-busy",
      String(RunnerTests.alertResolutionAllowance + RunnerTests.alertActivationDeadline)
    ]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    XCTAssertTrue(app.alerts.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    let alert = try resolveAlertBeforeTheCommand()

    let response = try handleAlert(alert, action: "accept", deadline: Date().addingTimeInterval(RunnerTests.alertActivationDeadline))

    // The fixture keeps an animation in flight until a button is answered or its backstop, which
    // outlasts resolution plus activation, stops it, and an in-flight animation is what XCTest waits
    // out before it synthesises an event. An answer that arrives while the app is still busy is one
    // activation did not wait to idle (#2546).
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 1; replacement actions: 0")
    XCTAssertEqual(app.staticTexts["agent-device-alert-busy-answer"].label, "Answered while busy")
  }

  @MainActor
  func testAlertActivationConfirmsBeforeDeadlineWithoutHandlingTheNotificationBanner() throws {
    try withNotificationBannerAlert { alert in
      var consultedInterruptions: [String] = []
      let monitor = addUIInterruptionMonitor(withDescription: "alert activation banner") { element in
        consultedInterruptions.append(element.identifier)
        return false
      }
      defer { removeUIInterruptionMonitor(monitor) }

      try assertAlertActivationDisablesInterruptionHandling(alert)
      let deadline = Date().addingTimeInterval(RunnerTests.alertActivationDeadline)
      let response = try handleAlert(alert, action: "accept", deadline: deadline)

      XCTAssertEqual(consultedInterruptions, [], "alert activation consulted XCTest's interruption handling")
      XCTAssertTrue(response.ok, String(describing: response.error))
      XCTAssertLessThan(Date(), deadline)
      XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 1; replacement actions: 0")
    }
  }

  @MainActor
  private func assertAlertActivationDisablesInterruptionHandling(_ alert: RunnerAlert) throws {
#if targetEnvironment(simulator)
    let button = try XCTUnwrap(alert.actions.first { $0.label == "OK" })
    let frame = button.frame
    var interruptionHandlingDisabled: Bool?
    let restore = try replaceSimulatorTouchPreparation { application, _, _, failure, _ in
      interruptionHandlingDisabled = (application.value(forKey: "doesNotHandleUIInterruptions") as? NSNumber)?.boolValue
      failure.pointee = Self.stubbedSimulatorHIDTapFailure as NSString
      return nil
    }
    defer { restore() }
    let outcome = try activateAlertButton(
      alert, button: button, action: "accept", frame: frame, deadline: .distantFuture
    )
    guard case .unsupported? = outcome else {
      return XCTFail("the stubbed HID tap must refuse, got \(String(describing: outcome))")
    }
    XCTAssertEqual(interruptionHandlingDisabled, true)
#endif
  }

  @MainActor
  private func launchReplacementAlert() throws -> RunnerAlert {
    app.launchArguments = ["--agent-device-alert-replacement-regression"]
    app.launch()
    XCTAssertTrue(app.alerts.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    return try resolveAlertBeforeTheCommand()
  }

  @MainActor
  private func tearDownReplacementAlert() {
    invalidateCachedTarget(reason: "unit_test_cleanup")
    app.terminate()
  }

  @MainActor
  private func withNotificationBannerAlert(_ assertions: (RunnerAlert) throws -> Void) throws {
    app.launchArguments = ["--agent-device-alert-replacement-regression", "--agent-device-alert-banner"]
    app.launch()
    let banner = XCUIApplication(bundleIdentifier: "com.apple.springboard")
      .descendants(matching: .any)["NotificationShortLookView"]
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
      _ = banner.waitForNonExistence(timeout: 15)
    }
    try acceptNotificationAuthorizationUntilAlertAppears()
    XCTAssertTrue(banner.waitForFixtureExistence(timeout: appExistenceTimeout), "the fixture keeps a banner up")
    let alert = try resolveAlertBeforeTheCommand()

    try assertions(alert)
  }

  /// A SpringBoard permission prompt that stands where the launch confirmation was is never the
  /// confirmation: the launch accept refuses it and taps nothing. The prompt only appears while this
  /// app's notification permission is undecided, as on a fresh simulator.
  @MainActor
  func testLaunchConfirmationAcceptLeavesASpringBoardPermissionPromptUntouched() throws {
    app.launchArguments = ["--agent-device-alert-replacement-regression", "--agent-device-alert-banner"]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let prompt = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
    guard prompt.waitForExistence(timeout: appExistenceTimeout) else {
      throw XCTSkip("notification permission is already decided, so SpringBoard raises no prompt")
    }
    let alert = try requireResolvedAlert(within: Self.alertResolutionAllowance)
    XCTAssertEqual(alert.source, .blockingSystemModal)

    let response = try handleAlert(
      alert, action: "accept",
      deadline: Date().addingTimeInterval(Self.alertActivationDeadline),
      launchConfirmationOnly: true
    )

    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertNotLaunchConfirmation)
    // A launch-only accept that lost its confirmation mid-command reports this prompt the same way.
    let changed = launchOnlyRefusal(
      alertChangedBeforeTapResponse(action: "accept"), deadline: Date().addingTimeInterval(Self.alertActivationDeadline)
    )
    XCTAssertEqual(changed.error?.code, RunnerWireErrorCode.alertNotLaunchConfirmation)
    XCTAssertTrue(prompt.exists, "the permission prompt stays unanswered")
    XCTAssertFalse(app.alerts.firstMatch.exists, "the app presents its alert only once permission is granted")
  }

  /// The banner fixture presents its alert only once this app may post notifications; a fresh
  /// simulator asks first, through SpringBoard.
  @MainActor
  private func acceptNotificationAuthorizationUntilAlertAppears() throws {
    let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons["Allow"]
    let fixtureAlert = app.alerts.firstMatch
    let deadline = Date().addingTimeInterval(appExistenceTimeout)
    while Date() < deadline, !fixtureAlert.exists {
      if allow.exists {
        let authorization = try requireResolvedAlert(deadline: deadline)
        let response = try handleAlert(authorization, action: "accept", deadline: deadline)
        XCTAssertTrue(response.ok, String(describing: response.error))
      } else {
        Thread.sleep(forTimeInterval: 0.25)
      }
    }
    XCTAssertTrue(fixtureAlert.exists, "the banner fixture needs notification authorization before it presents its alert")
  }

  /// Resolution reads the alert, its owner and every candidate button before anything is activated,
  /// and a contended hosted simulator has spent 40 s of reads there. These fixtures prove what
  /// activation and verification do, so they resolve first under this allowance, which only a failed
  /// resolution ever spends.
  static let alertResolutionAllowance: TimeInterval = 60

  /// The deadline activation and verification run under once the alert is resolved: a confirmed
  /// answer returns as soon as verification sees the replacement, so only a fixture whose answer is
  /// the deadline itself pays it in full. It buys the dozen reads after resolution 2.5 s each, above the
  /// 1.7 s a read cost on the worst hosted nights traced (#2708).
  static let alertActivationDeadline: TimeInterval = 30

  @MainActor
  private func resolveAlertBeforeTheCommand() throws -> RunnerAlert {
    try requireResolvedAlert(within: RunnerTests.alertResolutionAllowance)
  }

  @MainActor
  private func assertReplacementAlertUntouched(action: String, arguments: [String], confirmed: Bool) throws {
    app.launchArguments = ["--agent-device-alert-replacement-regression"] + arguments
    app.launch()
    defer {
      alertResolutionOverrideForTesting = nil
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    XCTAssertTrue(app.alerts.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    let original = try resolveAlertBeforeTheCommand()
    alertResolutionOverrideForTesting = { _ in .resolved(original) }
    let timeoutMs = Int(RunnerTests.alertActivationDeadline * 1000)
    let command = try runnerCommandFixture(
      #"{"command":"alert","commandId":"alert-replacement","action":"\#(action)","timeoutMs":\#(timeoutMs)}"#
    )
    let response = try executeOnMainPrepared(command: command, activeApp: app)
    alertResolutionOverrideForTesting = nil
    XCTAssertEqual(response.ok, confirmed, String(describing: response.error))
    if !confirmed { XCTAssertEqual(response.error?.code, "ALERT_DEADLINE_EXCEEDED") }
    XCTAssertTrue(app.alerts.firstMatch.exists, "the replacement must remain visible")
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 1; replacement actions: 0")
    let current = try resolveAlertBeforeTheCommand()
    let inspection = try handleAlert(current, action: "get", deadline: Date().addingTimeInterval(RunnerTests.alertActivationDeadline))
    XCTAssertTrue(inspection.ok)
    XCTAssertEqual(inspection.data?.items?.sorted(), ["Cancel", "OK"])
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 1; replacement actions: 0")
  }
#endif
}
