import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
import ObjectiveC.runtime

private enum RunnerTargetActivationSpy {
  static var state: XCUIApplication.State = .unknown
  static var activationCount = 0
  /// Read in order, before `state`, by the app this bundle id names.
  static var sequence: (bundleId: String, states: [XCUIApplication.State])?
}

private final class RunnerTargetActivationStub: NSObject {
  @objc var state: XCUIApplication.State {
    // The runner reads other apps too, such as SpringBoard; only the named one uses the sequence.
    guard let sequence = RunnerTargetActivationSpy.sequence else {
      return RunnerTargetActivationSpy.state
    }
    guard (value(forKey: "bundleID") as? String) == sequence.bundleId, !sequence.states.isEmpty
    else { return RunnerTargetActivationSpy.state }
    return RunnerTargetActivationSpy.sequence?.states.removeFirst() ?? .unknown
  }

  @objc func activate() {
    RunnerTargetActivationSpy.activationCount += 1
  }
}
#endif

extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
  @MainActor
  private func withStubbedTargetActivation(_ body: () -> Void) {
    let stateSelector = #selector(getter: XCUIApplication.state)
    let activateSelector = #selector(XCUIApplication.activate)
    guard
      let stateMethod = class_getInstanceMethod(XCUIApplication.self, stateSelector),
      let stateStubMethod = class_getInstanceMethod(RunnerTargetActivationStub.self, stateSelector),
      let activateMethod = class_getInstanceMethod(XCUIApplication.self, activateSelector),
      let activateStubMethod = class_getInstanceMethod(
        RunnerTargetActivationStub.self,
        activateSelector
      )
    else {
      return XCTFail("unable to install target activation spy")
    }
    let originalStateImplementation = method_getImplementation(stateMethod)
    let originalActivateImplementation = method_getImplementation(activateMethod)
    method_setImplementation(stateMethod, method_getImplementation(stateStubMethod))
    method_setImplementation(activateMethod, method_getImplementation(activateStubMethod))
    RunnerTargetActivationSpy.activationCount = 0
    defer {
      method_setImplementation(stateMethod, originalStateImplementation)
      method_setImplementation(activateMethod, originalActivateImplementation)
      RunnerTargetActivationSpy.state = .unknown
      RunnerTargetActivationSpy.sequence = nil
      RunnerTargetActivationSpy.activationCount = 0
      invalidateCachedTarget(reason: "unit_test_cleanup")
    }
    body()
  }

  @MainActor
  func testActivateTargetSkipsForegroundAndActivatesNonForegroundApplication() {
    withStubbedTargetActivation {
      RunnerTargetActivationSpy.state = .runningForeground
      textEntryTapWitness = TextEntryTapWitness(
        element: app,
        bundleId: "com.example.previous",
        processIdentifier: 41
      )
      // The happy path owes two things: no activation work at all, and no fact to disclose. Clearing
      // first makes the nil below a claim about THIS call rather than whatever an earlier test left.
      pendingTargetActivation = nil
      _ = activateTarget(bundleId: "com.example.foreground", reason: "unit_test")
      XCTAssertEqual(RunnerTargetActivationSpy.activationCount, 0)
      XCTAssertNil(textEntryTapWitness)
      XCTAssertNil(
        pendingTargetActivation,
        "an already-foreground command performed no repair and must stamp nothing (#2682)"
      )

      RunnerTargetActivationSpy.state = .runningBackground
      _ = activateTarget(bundleId: "com.example.background", reason: "unit_test")
      XCTAssertEqual(RunnerTargetActivationSpy.activationCount, 1)
      // The stamped state is the one read BEFORE `activate()` ran, so the fact describes what was
      // repaired. A value read after the repair would report `.runningForeground` here (#2682).
      XCTAssertEqual(
        pendingTargetActivation?.priorState,
        Int(XCUIApplication.State.runningBackground.rawValue)
      )
      XCTAssertEqual(pendingTargetActivation?.reason, "unit_test")
    }
  }

  @MainActor
  func testSkippedActivationAfterAnnouncedRelaunchKeepsAnElapsedWindow() {
    withStubbedTargetActivation {
      mainOwned.postSnapshotInteractionReadyUptime = nil
      RunnerTargetActivationSpy.state = .runningForeground
      mainOwned.app = app
      mainOwned.bundleId = "com.example.app"
      _ = resetTargetAfterExternalRelaunch()
      stampElapsedWindow(origin: .announcedRelaunch(bundleId: "com.example.app"))

      _ = activateTarget(bundleId: "com.example.app", reason: "bundle_changed")

      XCTAssertTrue(snapshotXCTestPenaltyWarmupExemption.consume())
      XCTAssertFalse(snapshotXCTestPenaltyWarmupExemption.consume())
      XCTAssertEqual(RunnerTargetActivationSpy.activationCount, 0)
      XCTAssertLessThan(measureStabilizationDuration(), firstInteractionAfterActivateDelay / 2)
      XCTAssertNil(firstInteractionWindow)
    }
  }

  @MainActor
  func testSkippedActivationAfterAnnouncedRelaunchWaitsOnlyForTheRemainingWindow() {
    withStubbedTargetActivation {
      mainOwned.postSnapshotInteractionReadyUptime = nil
      RunnerTargetActivationSpy.state = .runningForeground
      mainOwned.app = app
      mainOwned.bundleId = "com.example.app"
      _ = resetTargetAfterExternalRelaunch()
      let resetWindow = firstInteractionWindow
      sleepFor(firstInteractionAfterActivateDelay / 2)

      _ = activateTarget(bundleId: "com.example.app", reason: "bundle_changed")

      XCTAssertEqual(firstInteractionWindow?.readyUptime, resetWindow?.readyUptime)
      XCTAssertEqual(firstInteractionWindow?.origin, .announcedRelaunch(bundleId: "com.example.app"))
      XCTAssertLessThan(measureStabilizationDuration(), firstInteractionAfterActivateDelay * 0.75)
      XCTAssertNil(firstInteractionWindow)
    }
  }

  @MainActor
  func testAnnouncedRelaunchWaitsForTheAppStateToCatchUp() {
    _ = resetTargetAfterExternalRelaunch(stateTimeoutMs: 2_000)
    defer { firstInteractionWindow = nil }
    var states: [XCUIApplication.State] = [
      .notRunning, .unknown, .runningBackground, .runningForeground,
    ]

    XCTAssertTrue(awaitAnnouncedRelaunch { states.removeFirst() })
    XCTAssertTrue(states.isEmpty)
  }

  @MainActor
  func testOnlyACurrentAnnouncedRelaunchWaits() {
    defer { firstInteractionWindow = nil }
    let windows: [FirstInteractionWindow?] = [
      nil,
      FirstInteractionWindow(readyUptime: .infinity, origin: .activation),
      // A simulator or an XCTest-backed iPhone: the daemon sent no state timeout.
      FirstInteractionWindow(
        readyUptime: .infinity, origin: .announcedRelaunch(bundleId: "com.example.app")),
      FirstInteractionWindow(
        readyUptime: 0,
        origin: .announcedRelaunch(bundleId: "com.example.app"),
        stateDeadline: ProcessInfo.processInfo.systemUptime)
    ]
    for window in windows {
      firstInteractionWindow = window
      XCTAssertFalse(
        awaitAnnouncedRelaunch {
          XCTFail("must not poll for \(String(describing: window))")
          return .runningForeground
        })
    }
  }

  @MainActor
  func testReadThatWaitedNeverStartsAnAppThatExitedAgain() throws {
    let command = try runnerCommandFixture(
      #"{"command":"findText","text":"x","appBundleId":"com.example.app"}"#)
    withStubbedTargetActivation {
      _ = resetTargetAfterExternalRelaunch(stateTimeoutMs: 2_000)
      RunnerTargetActivationSpy.state = .notRunning
      // The app starts, is seen once in the foreground, and crashes.
      RunnerTargetActivationSpy.sequence = (
        "com.example.app", [.notRunning, .notRunning, .runningForeground]
      )

      guard case .response(let response) = prepareActiveCommandContext(command: command) else {
        return XCTFail("a read of an exited app must be refused")
      }

      XCTAssertEqual(RunnerTargetActivationSpy.sequence?.states, [])
      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.appNotRunning)
      XCTAssertEqual(RunnerTargetActivationSpy.activationCount, 0)
    }
  }

  @MainActor
  func testAnnouncedRelaunchWithNoBoundTargetCoversWhicheverBundleActivatesNext() {
    withStubbedTargetActivation {
      mainOwned.postSnapshotInteractionReadyUptime = nil
      RunnerTargetActivationSpy.state = .runningForeground
      invalidateCachedTarget(reason: "unit_test_setup")
      _ = resetTargetAfterExternalRelaunch()
      XCTAssertEqual(firstInteractionWindow?.origin, .announcedRelaunch(bundleId: nil))
      stampElapsedWindow(origin: .announcedRelaunch(bundleId: nil))

      _ = activateTarget(bundleId: "com.example.app", reason: "bundle_changed")

      XCTAssertTrue(snapshotXCTestPenaltyWarmupExemption.consume())
      XCTAssertFalse(snapshotXCTestPenaltyWarmupExemption.consume())
      XCTAssertLessThan(measureStabilizationDuration(), firstInteractionAfterActivateDelay / 2)
    }
  }

  @MainActor
  func testSkippedActivationOfAnotherBundleThanTheAnnouncedRelaunchStampsFresh() {
    withStubbedTargetActivation {
      mainOwned.postSnapshotInteractionReadyUptime = nil
      RunnerTargetActivationSpy.state = .runningForeground
      stampElapsedWindow(origin: .announcedRelaunch(bundleId: "com.example.a"))

      _ = activateTarget(bundleId: "com.example.b", reason: "bundle_changed")

      XCTAssertFalse(snapshotXCTestPenaltyWarmupExemption.isPending)
      XCTAssertEqual(firstInteractionWindow?.origin, .activation)
      XCTAssertGreaterThanOrEqual(
        measureStabilizationDuration(),
        firstInteractionAfterActivateDelay * 0.8
      )
    }
  }

  @MainActor
  func testStaleActivationWindowSurvivingTerminateInvalidationStampsFreshOnSkippedActivation() {
    withStubbedTargetActivation {
      mainOwned.postSnapshotInteractionReadyUptime = nil
      RunnerTargetActivationSpy.state = .runningForeground
      mainOwned.app = app
      mainOwned.bundleId = "com.example.app"
      stampElapsedWindow(origin: .activation)

      invalidateCachedTarget(reason: "target_terminated")
      _ = activateTarget(bundleId: "com.example.app", reason: "bundle_changed")

      XCTAssertEqual(RunnerTargetActivationSpy.activationCount, 0)
      XCTAssertGreaterThanOrEqual(
        measureStabilizationDuration(),
        firstInteractionAfterActivateDelay * 0.8
      )
    }
  }

  @MainActor
  func testAnnouncedRelaunchWindowDoesNotSurviveALaterInvalidation() {
    withStubbedTargetActivation {
      mainOwned.postSnapshotInteractionReadyUptime = nil
      RunnerTargetActivationSpy.state = .runningForeground
      mainOwned.app = app
      mainOwned.bundleId = "com.example.app"
      _ = resetTargetAfterExternalRelaunch()
      stampElapsedWindow(origin: .announcedRelaunch(bundleId: "com.example.app"))

      invalidateCachedTarget(reason: "ax_snapshot_failure")
      _ = activateTarget(bundleId: "com.example.app", reason: "bundle_changed")

      XCTAssertEqual(RunnerTargetActivationSpy.activationCount, 0)
      XCTAssertGreaterThanOrEqual(
        measureStabilizationDuration(),
        firstInteractionAfterActivateDelay * 0.8
      )
    }
  }

  @MainActor
  func testSkippedActivationWithoutAWindowStampsOne() {
    withStubbedTargetActivation {
      mainOwned.postSnapshotInteractionReadyUptime = nil
      RunnerTargetActivationSpy.state = .runningForeground
      firstInteractionWindow = nil

      _ = activateTarget(bundleId: "com.example.app", reason: "bundle_changed")

      XCTAssertEqual(firstInteractionWindow?.origin, .activation)
      XCTAssertGreaterThanOrEqual(
        measureStabilizationDuration(),
        firstInteractionAfterActivateDelay * 0.8
      )
    }
  }

  @MainActor
  func testPerformedActivationReplacesAnElapsedAnnouncedWindow() {
    withStubbedTargetActivation {
      mainOwned.postSnapshotInteractionReadyUptime = nil
      RunnerTargetActivationSpy.state = .runningBackground
      stampElapsedWindow(origin: .announcedRelaunch(bundleId: "com.example.app"))

      _ = activateTarget(bundleId: "com.example.app", reason: "bundle_changed")

      XCTAssertFalse(snapshotXCTestPenaltyWarmupExemption.isPending)
      XCTAssertEqual(RunnerTargetActivationSpy.activationCount, 1)
      XCTAssertEqual(firstInteractionWindow?.origin, .activation)
      XCTAssertGreaterThanOrEqual(
        measureStabilizationDuration(),
        firstInteractionAfterActivateDelay * 0.8
      )
    }
  }

  @MainActor
  private func stampElapsedWindow(origin: FirstInteractionWindow.Origin) {
    firstInteractionWindow = FirstInteractionWindow(
      readyUptime: ProcessInfo.processInfo.systemUptime - 1,
      origin: origin
    )
  }
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
  func testCachedTargetRefreshRequiresChangedPositiveProcessIdentity() {
    XCTAssertFalse(
      Self.shouldRefreshCachedTarget(
        cachedProcessIdentifier: nil,
        observedProcessIdentifier: 42
      )
    )
    XCTAssertFalse(
      Self.shouldRefreshCachedTarget(
        cachedProcessIdentifier: 42,
        observedProcessIdentifier: 42
      )
    )
    XCTAssertTrue(
      Self.shouldRefreshCachedTarget(
        cachedProcessIdentifier: 41,
        observedProcessIdentifier: 42
      )
    )
  }

  func testSnapshotPenaltyWarmupExemptionIsConsumedOnce() {
    snapshotXCTestPenaltyWarmupExemption.isPending = true

    XCTAssertTrue(snapshotXCTestPenaltyWarmupExemption.consume())
    XCTAssertFalse(snapshotXCTestPenaltyWarmupExemption.consume())
  }

  func testSnapshotPenaltyCanBeClearedAcrossTargetProcessReplacement() {
    penalizeSnapshotXCTestChannel(bundleId: "com.example.app", reason: "test")
    XCTAssertTrue(isSnapshotXCTestChannelPenalized(bundleId: "com.example.app"))

    clearSnapshotXCTestChannelPenalty(reason: "target_process_changed")

    XCTAssertFalse(isSnapshotXCTestChannelPenalized(bundleId: "com.example.app"))
  }

  @MainActor
  func testCachedTargetInvalidationClearsProcessBoundState() {
    mainOwned.app = app
    mainOwned.bundleId = "com.example.app"
    mainOwned.processIdentifier = 42
    snapshotXCTestPenaltyWarmupExemption.isPending = true

    invalidateCachedTarget(reason: "unit_test")

    XCTAssertNil(mainOwned.app)
    XCTAssertNil(mainOwned.bundleId)
    XCTAssertNil(mainOwned.processIdentifier)
    XCTAssertFalse(snapshotXCTestPenaltyWarmupExemption.isPending)
  }

  func testTextEntryTapWitnessIsBoundToTargetIdentity() {
    let witness = TextEntryTapWitness(
      element: app,
      bundleId: "com.example.app",
      processIdentifier: 42
    )

    XCTAssertTrue(witness.matches(bundleId: "com.example.app", processIdentifier: 42))
    XCTAssertFalse(witness.matches(bundleId: "com.example.other", processIdentifier: 42))
    XCTAssertFalse(witness.matches(bundleId: "com.example.app", processIdentifier: 43))
  }

  @MainActor
  func testTargetResetInvalidatesProcessBoundStateWithoutRestartingRunner() {
    mainOwned.app = app
    mainOwned.bundleId = "com.example.app"
    mainOwned.processIdentifier = 42
    snapshotXCTestPenaltyWarmupExemption.isPending = true
    firstInteractionWindow = nil
    penalizeSnapshotXCTestChannel(bundleId: "com.example.app", reason: "test")
    XCTAssertTrue(isSnapshotXCTestChannelPenalized(bundleId: "com.example.app"))

    let response = resetTargetAfterExternalRelaunch()

    XCTAssertTrue(response.ok)
    XCTAssertNil(mainOwned.app)
    XCTAssertNil(mainOwned.bundleId)
    XCTAssertNil(mainOwned.processIdentifier)
    XCTAssertFalse(snapshotXCTestPenaltyWarmupExemption.isPending)
    XCTAssertFalse(isSnapshotXCTestChannelPenalized(bundleId: "com.example.app"))
    XCTAssertEqual(firstInteractionWindow?.origin, .announcedRelaunch(bundleId: "com.example.app"))
  }

  /// The settling window is a deadline measured from the activation, not a pause charged at the
  /// interaction. A caller that already spent the window elsewhere waits for nothing; one that
  /// arrives immediately still waits. Without the deadline both cases sleep the full delay.
  @MainActor
  func testFirstInteractionStabilizationWaitsOnlyForTheRemainderOfTheWindow() {
    mainOwned.postSnapshotInteractionReadyUptime = nil

    // An activation whose window has already elapsed: the caller spent it getting back to us.
    firstInteractionWindow = FirstInteractionWindow(
      readyUptime: ProcessInfo.processInfo.systemUptime - 1,
      origin: .activation
    )
    let elapsedAfterSatisfiedWindow = measureStabilizationDuration()
    XCTAssertLessThan(elapsedAfterSatisfiedWindow, firstInteractionAfterActivateDelay / 2)
    XCTAssertNil(firstInteractionWindow)

    // A fresh activation still gets the whole guard.
    beginFirstInteractionStabilization()
    let elapsedAfterFreshActivation = measureStabilizationDuration()
    XCTAssertGreaterThanOrEqual(
      elapsedAfterFreshActivation,
      firstInteractionAfterActivateDelay * 0.8
    )
    XCTAssertNil(firstInteractionWindow)
  }

  /// The post-snapshot settling window is a deadline measured from snapshot completion, not a
  /// pause charged at the interaction. Elapsed time counts towards it and the deadline clears
  /// once consumed.
  @MainActor
  func testPostSnapshotStabilizationWaitsOnlyForTheRemainderOfTheWindow() {
    firstInteractionWindow = nil

    // A snapshot whose window has already elapsed: the caller spent it reading the result.
    mainOwned.postSnapshotInteractionReadyUptime = ProcessInfo.processInfo.systemUptime - 1
    let elapsedAfterSatisfiedWindow = measureStabilizationDuration()
    XCTAssertLessThan(elapsedAfterSatisfiedWindow, postSnapshotInteractionDelay / 2)
    XCTAssertNil(mainOwned.postSnapshotInteractionReadyUptime)

    // An immediate post-snapshot interaction still gets the whole guard.
    beginPostSnapshotInteractionStabilization()
    XCTAssertNotNil(mainOwned.postSnapshotInteractionReadyUptime)
    let elapsedAfterImmediateSnapshot = measureStabilizationDuration()
    XCTAssertGreaterThanOrEqual(
      elapsedAfterImmediateSnapshot,
      postSnapshotInteractionDelay * 0.8
    )
    XCTAssertNil(mainOwned.postSnapshotInteractionReadyUptime)

    // Once consumed, a subsequent interaction does not sleep again.
    let elapsedAfterClearedDeadline = measureStabilizationDuration()
    XCTAssertLessThan(elapsedAfterClearedDeadline, postSnapshotInteractionDelay / 2)
    XCTAssertNil(mainOwned.postSnapshotInteractionReadyUptime)

    // Partial elapsed time sleeps only the remaining fraction of the window.
    beginPostSnapshotInteractionStabilization()
    sleepFor(postSnapshotInteractionDelay / 2)
    let elapsedAfterPartialWindow = measureStabilizationDuration()
    XCTAssertGreaterThanOrEqual(
      elapsedAfterPartialWindow,
      postSnapshotInteractionDelay * 0.3
    )
    XCTAssertLessThan(elapsedAfterPartialWindow, postSnapshotInteractionDelay * 0.75)
    XCTAssertNil(mainOwned.postSnapshotInteractionReadyUptime)
  }

  @MainActor
  func testPostSnapshotDeadlineSurvivesTargetResetWithoutDoubleChargingActivationWindow() {
    beginPostSnapshotInteractionStabilization()
    let stampedDeadline = mainOwned.postSnapshotInteractionReadyUptime
    XCTAssertNotNil(stampedDeadline)

    invalidateCachedTarget(reason: "unit_test")
    XCTAssertEqual(mainOwned.postSnapshotInteractionReadyUptime, stampedDeadline)

    _ = resetTargetAfterExternalRelaunch()
    XCTAssertEqual(mainOwned.postSnapshotInteractionReadyUptime, stampedDeadline)
    XCTAssertNotNil(firstInteractionWindow)

    let elapsed = measureStabilizationDuration()
    XCTAssertGreaterThanOrEqual(elapsed, firstInteractionAfterActivateDelay * 0.8)
    XCTAssertLessThan(
      elapsed,
      firstInteractionAfterActivateDelay + postSnapshotInteractionDelay * 0.5
    )
    XCTAssertNil(mainOwned.postSnapshotInteractionReadyUptime)
    XCTAssertNil(firstInteractionWindow)
  }

  @MainActor
  private func measureStabilizationDuration() -> TimeInterval {
    let startedAt = ProcessInfo.processInfo.systemUptime
    applyInteractionStabilizationIfNeeded()
    return ProcessInfo.processInfo.systemUptime - startedAt
  }
#endif
}
