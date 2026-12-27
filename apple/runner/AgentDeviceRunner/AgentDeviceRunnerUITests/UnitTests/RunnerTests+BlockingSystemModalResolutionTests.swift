import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
  /// The remote-host mirror belongs to SpringBoard alone: its tree mirrors AccessorySetupUI's
  /// modals into itself, so only a zero-action SpringBoard modal probes there. A PineBoard
  /// zero-action modal has no mirror to prove and stays unresolved (#4653).
  func testRemoteHostProbeIsSpringBoardOnlyAndZeroActionOnly() {
    XCTAssertTrue(RemoteHostedSystemModalPolicy.shouldProbeRemoteHost(host: .springboard, hostActionCount: 0))
    XCTAssertFalse(
      RemoteHostedSystemModalPolicy.shouldProbeRemoteHost(host: .pineboard, hostActionCount: 0),
      "PineBoard has no remote-host mirror"
    )
    XCTAssertFalse(RemoteHostedSystemModalPolicy.shouldProbeRemoteHost(host: nil, hostActionCount: 0))
    XCTAssertFalse(RemoteHostedSystemModalPolicy.shouldProbeRemoteHost(host: .springboard, hostActionCount: 1))
    XCTAssertFalse(RemoteHostedSystemModalPolicy.shouldProbeRemoteHost(host: .pineboard, hostActionCount: 1))
  }

  func testRemoteHostStateGateFailsClosedToForeground() {
    XCTAssertTrue(RemoteHostedSystemModalPolicy.isEligibleHostState(.runningForeground))
    XCTAssertFalse(RemoteHostedSystemModalPolicy.isEligibleHostState(.runningBackground))
    XCTAssertFalse(RemoteHostedSystemModalPolicy.isEligibleHostState(.notRunning))
    XCTAssertFalse(RemoteHostedSystemModalPolicy.isEligibleHostState(.unknown))
  }

  func testRequiredModalReadPreservesSuccessfulEmptyAndOptionalValues() throws {
    let elements: [XCUIElement] = try readModalValue(deadline: .distantFuture) { [] }
    XCTAssertTrue(elements.isEmpty)
    let element: XCUIElement? = try readModalValue(deadline: .distantFuture) { nil as XCUIElement? }
    XCTAssertNil(element)
    let visible = try readModalValue(deadline: .distantFuture) { false }
    XCTAssertFalse(visible)
    XCTAssertNoThrow(try readModalValue(deadline: .distantFuture) { () })
  }

  /// The probe's modal scope: the one windows query matches a window holding an alert or a sheet,
  /// and nothing else, so a host's ordinary windows are never walked for modals.
  func testBlockingSystemModalWindowQueryMatchesAlertsAndSheetsOnly() {
    let predicate = Self.blockingSystemModalWindowPredicate
    let matches: (XCUIElement.ElementType) -> Bool = {
      predicate.evaluate(with: ["elementType": $0.rawValue])
    }
    XCTAssertTrue(matches(.alert))
    XCTAssertTrue(matches(.sheet))
    for other: XCUIElement.ElementType in [.window, .other, .button, .staticText, .dialog] {
      XCTAssertFalse(matches(other), "\(other.rawValue)")
    }
  }

#if os(iOS)
  /// No SpringBoard modal, the common case, costs one windows query for both modal types.
  @MainActor
  func testNoBlockingSystemModalCostsOneWindowsQuery() throws {
    var queries = 0
    modalElementsQueryOverrideForTesting = {
      queries += 1
      return []
    }
    defer { modalElementsQueryOverrideForTesting = nil }
    XCTAssertNil(try firstBlockingSystemModal(in: springboard))
    XCTAssertEqual(queries, 1)
  }

  @MainActor
  func testAlertRequiredQueryFailureNeverReportsAbsence() throws {
    modalElementsQueryOverrideForTesting = {
      NSException(name: .internalInconsistencyException, reason: "injected required query failure", userInfo: nil).raise()
      return []
    }
    defer { modalElementsQueryOverrideForTesting = nil }
    XCTAssertThrowsError(try firstBlockingSystemModal(in: springboard)) { error in
      guard case ModalReadFailure.queryFailed = error else { return XCTFail("unexpected error: \(error)") }
    }
    for action in ["get", "accept", "wait"] {
      let command = try runnerCommandFixture(
        #"{"command":"alert","commandId":"required-query-\#(action)","action":"\#(action)"}"#
      )
      let response = try executeOnMainPrepared(command: command, activeApp: app)
      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertUnresolved, action)
    }
  }

  @MainActor
  func testAlertSpentSearchDeadlineNeverReportsAbsence() throws {
    let deadline = Date.distantPast
    XCTAssertThrowsError(try firstBlockingSystemModal(in: springboard, deadline: deadline)) { error in
      guard case ModalReadFailure.deadlineExceeded = error else { return XCTFail("unexpected error: \(error)") }
    }
    for action in ["get", "accept", "wait"] {
      let command = try runnerCommandFixture(
        #"{"command":"alert","commandId":"spent-search-\#(action)","action":"\#(action)"}"#
      )
      let response = try executeOnMainPrepared(command: command, activeApp: app, alertDeadline: deadline)
      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertUnresolved, action)
    }
  }

  @MainActor
  func testAlertSearchFinishingAfterDeadlineNeverReportsAbsence() {
    modalElementsQueryOverrideForTesting = {
      Thread.sleep(forTimeInterval: 0.02)
      return []
    }
    defer { modalElementsQueryOverrideForTesting = nil }
    guard case .unresolved = resolveBlockingSystemModal(deadline: Date().addingTimeInterval(0.01)) else {
      return XCTFail("an empty query that finished too late cannot establish absence")
    }
  }

  @MainActor
  func testAlertSuccessfulEmptySearchIsAbsent() {
    modalElementsQueryOverrideForTesting = { [] }
    defer { modalElementsQueryOverrideForTesting = nil }
    guard case .absent = resolveBlockingSystemModal(deadline: .distantFuture) else {
      return XCTFail("a completed empty search establishes absence")
    }
  }

  @MainActor
  func testAlertRequiredActionsQueryFailureThrows() {
    modalElementsQueryOverrideForTesting = {
      NSException(name: .internalInconsistencyException, reason: "injected actions query failure", userInfo: nil).raise()
      return []
    }
    defer { modalElementsQueryOverrideForTesting = nil }
    XCTAssertThrowsError(try readModalActions(in: app, deadline: .distantFuture)) { error in
      guard case ModalReadFailure.queryFailed = error else { return XCTFail("unexpected error: \(error)") }
    }
  }

  @MainActor
  func testUnreadableRemoteModalMirrorNeverResolvesAsAnEmptyAlert() throws {
    app.launchArguments = ["--agent-device-alert-replacement-regression"]
    app.launch()
    defer {
      modalElementsQueryOverrideForTesting = nil
      app.terminate()
    }
    let modal = app.alerts.firstMatch
    XCTAssertTrue(modal.waitForFixtureExistence(timeout: appExistenceTimeout))
    let window = app.windows.firstMatch
    var queryIndex = 0
    modalElementsQueryOverrideForTesting = {
      queryIndex += 1
      switch queryIndex {
      case 1: return [window]
      case 2: return [modal]
      default: return []
      }
    }
    for action in ["get", "accept", "dismiss", "wait"] {
      queryIndex = 0
      let command = try runnerCommandFixture(
        #"{"command":"alert","commandId":"unreadable-mirror-\#(action)","action":"\#(action)"}"#
      )
      let response = try executeOnMainPrepared(command: command, activeApp: app)
      XCTAssertFalse(response.ok, action)
      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertUnresolved, action)
    }
    XCTAssertEqual(app.staticTexts["agent-device-alert-actions"].label, "First actions: 0; replacement actions: 0")
  }

  @MainActor
  func testAlertWithNoEnabledButtonsStaysResolved() throws {
    app.launchArguments = ["--agent-device-alert-replacement-regression", "--agent-device-alert-replacement-disabled-buttons"]
    app.launch()
    defer { app.terminate() }
    let root = app.alerts.firstMatch
    XCTAssertTrue(root.waitForFixtureExistence(timeout: appExistenceTimeout))
    let buttons = root.buttons.allElementsBoundByIndex
    XCTAssertEqual(buttons.count, 2)
    XCTAssertTrue(buttons.allSatisfy { !$0.isEnabled })
    guard case .resolved(let alert) = resolveAlert(
      app: app, deadline: Date().addingTimeInterval(Self.defaultAlertCommandTimeout)
    ) else { return XCTFail("a recognized surface remains resolved without enabled buttons") }
    XCTAssertEqual(alert.source, .appAlert)
    XCTAssertEqual(alert.actions.count, 2)
    let inspection = try handleAlert(alert, action: "get", deadline: .distantFuture)
    XCTAssertTrue(inspection.ok)
    XCTAssertEqual(inspection.data?.message, "First confirmation")
    XCTAssertEqual(inspection.data?.items, ["Cancel", "OK"])
    for action in ["accept", "dismiss"] {
      let response = try handleAlert(alert, action: action, deadline: .distantFuture)
      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertButtonNotFound, action)
    }
  }

  @MainActor
  func testAppAlertWithoutHittableControlsRemainsRetriableUntilControlsAppear() throws {
    for action in ["get", "wait", "accept", "dismiss"] {
      app.launchArguments = ["--agent-device-alert-replacement-regression"]
      app.launch()
      defer {
        modalElementsQueryOverrideForTesting = nil
        invalidateCachedTarget(reason: "unit_test_cleanup")
        app.terminate()
      }
      let root = app.alerts.firstMatch
      XCTAssertTrue(root.waitForFixtureExistence(timeout: appExistenceTimeout))
      let covered = app.staticTexts["agent-device-alert-actions"]
      XCTAssertTrue(covered.exists)
      XCTAssertFalse(covered.isHittable)
      var queryIndex = 0
      modalElementsQueryOverrideForTesting = {
        queryIndex += 1
        if queryIndex <= 2 { return [] }
        if queryIndex == 3 { return [root] }
        return [covered]
      }
      let command = try runnerCommandFixture(
        #"{"command":"alert","commandId":"app-controls-\#(action)","action":"\#(action)"}"#
      )
      for _ in 0..<2 {
        queryIndex = 0
        let response = try executeOnMainPrepared(command: command, activeApp: app)
        XCTAssertFalse(response.ok, action)
        XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertUnresolved, action)
      }
      XCTAssertEqual(covered.label, "First actions: 0; replacement actions: 0")
      modalElementsQueryOverrideForTesting = nil
      let response = try executeOnMainPrepared(command: command, activeApp: app)
      XCTAssertTrue(response.ok, "\(action): \(String(describing: response.error))")
      if action == "get" || action == "wait" {
        XCTAssertEqual(response.data?.items, ["Cancel", "OK"])
      } else {
        XCTAssertEqual(covered.label, "First actions: 1; replacement actions: 0")
      }
    }
  }
#endif

  // The host table is the one source for which shell hosts the blocking system modals of each
  // platform (#4653). tvOS names PineBoard and never SpringBoard: probing com.apple.springboard on
  // tvOS is what #1351 removed, and the table is where that stays true.
  func testSystemModalHostTableNamesEachPlatformsShell() {
    XCTAssertEqual(SystemModalHostPolicy.host(for: .ios), .springboard)
    XCTAssertEqual(SystemModalHostPolicy.host(for: .ipados), .springboard)
    XCTAssertEqual(SystemModalHostPolicy.host(for: .visionos), .springboard)
    XCTAssertEqual(SystemModalHostPolicy.host(for: .tvos), .pineboard)
    XCTAssertNotEqual(SystemModalHostPolicy.host(for: .tvos), .springboard, "tvOS must never probe SpringBoard (#1351)")
    XCTAssertNil(SystemModalHostPolicy.host(for: .macos))
    XCTAssertNil(SystemModalHostPolicy.host(for: .watchos))
    #if os(tvOS)
      // On a tvOS runner the compiled selector is the table's own tvOS row: the live probe reads
      // PineBoard and never SpringBoard (#4653, #1351). No CI lane runs a tvOS bundle yet.
      XCTAssertEqual(SystemModalHostPolicy.platform, .pineboard)
    #elseif os(macOS)
      // The host lane's own control: this binary's platform names no host.
      XCTAssertNil(SystemModalHostPolicy.platform)
    #endif
  }

  /// tvOS answers a modal by focus, so its modal tree reports the focused action; a SpringBoard
  /// modal is tapped by position and its tree stays focus-free as it is today.
  func testOnlyTheTvOsShellHostReportsAFocusedAction() {
    XCTAssertTrue(SystemModalHost.pineboard.reportsFocusedAction)
    XCTAssertFalse(SystemModalHost.springboard.reportsFocusedAction)
  }

  // A platform that names no host (`SystemModalHostPolicy.platform` is nil on macOS) means modal
  // resolution must return `.absent` without probing any host app (#1351). `resolveBlockingSystemModal`
  // takes that decision at RUNTIME off the same table on macOS, so the host lane runs the real
  // branch on every PR.
  //
  // Its former sibling `testBlockingSystemAlertSnapshotIsNilOnTvOS` is deleted rather than
  // widened: `blockingSystemAlertSnapshot` is `#if os(macOS) return nil`, so on the only lane
  // that could run it the assertion would pin a compile-time literal — a green that no change
  // to the runner could turn red. The runtime gate it meant to cover is this test's subject,
  // and the nil it returns on macOS is the compiler's business, not a test's.
  #if os(macOS)
  func testResolveBlockingSystemModalIsAbsentAndUnprobedWithoutHost() {
    var queries = 0
    modalElementsQueryOverrideForTesting = {
      queries += 1
      return []
    }
    defer { modalElementsQueryOverrideForTesting = nil }
    guard case .absent = resolveBlockingSystemModal(deadline: .distantFuture) else {
      XCTFail("blocking system-modal resolution must be .absent without a host")
      return
    }
    XCTAssertEqual(queries, 0, "a platform without a modal host must not probe any host app")
  }
  #endif

  /// A present host app runs the probe: the resolution reads the host's modal windows through the
  /// production route, and an empty answer is absence. The app pin stands in for a host bundle id
  /// the macOS host cannot construct.
  func testResolveBlockingSystemModalProbesTheModeledHost() {
    systemModalHostAppOverrideForTesting = app
    var queries = 0
    modalElementsQueryOverrideForTesting = {
      queries += 1
      return []
    }
    defer {
      systemModalHostAppOverrideForTesting = nil
      modalElementsQueryOverrideForTesting = nil
    }
    guard case .absent = resolveBlockingSystemModal(deadline: .distantFuture) else {
      XCTFail("a present host whose modal windows are empty resolves as absence")
      return
    }
    XCTAssertEqual(queries, 1, "the probe reads the host's modal windows once")
  }
}
#endif
