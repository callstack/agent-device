import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
import ObjectiveC.runtime

#if targetEnvironment(simulator)
private final class ScrollContactStub: NSObject {
  var sent = false
  var attempts = 0

  @objc(dispatchScrollSamples:screenSize:touchDown:)
  func dispatch(_ samples: NSArray, screenSize: CGSize, touchDown: UnsafeMutablePointer<ObjCBool>) -> NSString? {
    attempts += 1
    touchDown.pointee = ObjCBool(sent)
    return "forced contact failure"
  }
}
#endif

/// Fails every synthesized drag, before handing its record to XCTest unless told otherwise.
private final class RunnerSynthesizedSwipeFailureStub: NSObject {
  static var lastDrag: RunnerSynthesizedDrag?
  static var dispatchedBeforeFailing = false
  @objc(synthesizeDragWithApplication:resolvedWindow:interfaceOrientation:drag:dispatched:)
  class func synthesizeSwipe(
    application: XCUIApplication,
    resolvedWindow: Any?,
    interfaceOrientation: Int,
    drag: RunnerSynthesizedDrag,
    dispatched: UnsafeMutablePointer<ObjCBool>?
  ) -> String? {
    lastDrag = drag
    dispatched?.pointee = ObjCBool(dispatchedBeforeFailing)
    return "forced private synthesis failure"
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
#if os(iOS)
#if targetEnvironment(simulator)
  @MainActor
  func testSimulatorScrollReportsContactBoundaryWithoutRetry() throws {
    let touch = ScrollContactStub()
    let restore = try replaceSimulatorTouchPreparation { _, _, _, _, _ in touch }
    defer { restore() }
    let command = #"{"command":"scroll","direction":"down","durationMs":240,"scrollReleaseBehavior":"controlled"}"#

    let refused = try flingWithFailingSynthesis(dispatchedBeforeFailing: false, command: command)
    XCTAssertEqual(touch.attempts, 1)
    XCTAssertNil(RunnerSynthesizedSwipeFailureStub.lastDrag)
    XCTAssertEqual(refused.error?.message, "forced contact failure")
    XCTAssertEqual(refused.error?.code, RunnerWireErrorCode.synthesizedGestureNotDispatched)

    touch.sent = true
    let interrupted = try flingWithFailingSynthesis(dispatchedBeforeFailing: false, command: command)
    XCTAssertEqual(touch.attempts, 2)
    XCTAssertNil(RunnerSynthesizedSwipeFailureStub.lastDrag)
    XCTAssertEqual(interrupted.error?.code, RunnerWireErrorCode.synthesizedGestureOutcomeUnknown)
  }

  func testSimulatorScrollRequiresMeasuredDurationAndDisplay() {
    func usesHID(
      _ duration: Double, orientation: Int = RunnerInterfaceOrientation.portrait,
      screens: Int = 1, panel: Bool = false
    ) -> Bool {
      Self.usesSimulatorScroll(
        durationMs: duration, orientation: orientation, screenCount: screens, hasLitPanel: panel
      )
    }
    XCTAssertTrue(usesHID(240))
    XCTAssertTrue(usesHID(400))
    XCTAssertFalse(usesHID(239))
    XCTAssertFalse(usesHID(401))
    XCTAssertFalse(usesHID(400, orientation: RunnerInterfaceOrientation.landscapeLeft))
    XCTAssertFalse(usesHID(400, screens: 2))
    XCTAssertFalse(usesHID(400, panel: true))
  }

  @MainActor
  func testSimulatorScrollPreparationFailurePreservesCauseAndNeverSynthesizes() throws {
    let restore = try makeSimulatorHIDTapUnavailable()
    defer { restore() }
    let response = try flingWithFailingSynthesis(
      dispatchedBeforeFailing: false,
      command: #"{"command":"scroll","direction":"down","durationMs":400,"scrollReleaseBehavior":"controlled"}"#
    )
    XCTAssertNil(RunnerSynthesizedSwipeFailureStub.lastDrag)
    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.synthesizedGestureNotDispatched)
    XCTAssertEqual(response.error?.message, Self.stubbedSimulatorHIDTapFailure)
  }

  @MainActor
  func testSimulatorScrollReportsUnreadableRoutedDisplayBeforeContact() throws {
    let touch = ScrollContactStub()
    let restore = try replaceSimulatorTouchPreparation { _, _, screen, _, _ in
      screen?.pointee = SizedScreenFixture(widthPx: 1320, heightPx: 2868, scale: 0)
      return touch
    }
    defer { restore() }
    let response = try flingWithFailingSynthesis(
      dispatchedBeforeFailing: false,
      command: #"{"command":"scroll","direction":"down","durationMs":400,"scrollReleaseBehavior":"controlled"}"#
    )
    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.synthesizedGestureNotDispatched)
    XCTAssertEqual(response.error?.message, "Scroll could not measure the screen hosting the app's window before touch-down.")
    XCTAssertTrue(response.error?.hint?.contains("Retry after the app is foregrounded") == true)
    XCTAssertEqual(touch.attempts, 0)
    XCTAssertNil(RunnerSynthesizedSwipeFailureStub.lastDrag)
  }

  @MainActor
  func testSimulatorScrollDoesNotTouchTheDisplayAfterTargetExit() throws {
    let touch = ScrollContactStub()
    let restore = try replaceSimulatorTouchPreparation { _, _, _, _, _ in
      MainActor.assumeIsolated { self.app.terminate() }
      return touch
    }
    defer { restore() }
    let response = try flingWithFailingSynthesis(
      dispatchedBeforeFailing: false,
      command: #"{"command":"scroll","direction":"down","durationMs":400,"scrollReleaseBehavior":"controlled"}"#
    )
    XCTAssertEqual(touch.attempts, 0)
    XCTAssertNil(RunnerSynthesizedSwipeFailureStub.lastDrag)
    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.synthesizedGestureNotDispatched)
    XCTAssertEqual(response.error?.message, "The scroll target left the foreground before touch-down.")
  }

  @MainActor
  func testScrollOutsideTheHIDProfileUsesXCTestWithoutPreparingHID() throws {
    let restore = try replaceSimulatorTouchPreparation { _, _, _, _, _ in
      XCTFail("Expected XCTest without HID preparation")
      return nil
    }
    defer { restore() }
    for command in [
      #"{"command":"scroll","direction":"down","durationMs":180,"scrollReleaseBehavior":"controlled"}"#,
      #"{"command":"scroll","direction":"up","durationMs":400,"scrollReleaseBehavior":"controlled"}"#,
      #"{"command":"scroll","direction":"down","durationMs":400}"#,
      #"{"command":"scroll","direction":"down","durationMs":400,"scrollReleaseBehavior":"inertial"}"#,
    ] {
      let response = try flingWithFailingSynthesis(dispatchedBeforeFailing: false, command: command)
      XCTAssertNotNil(RunnerSynthesizedSwipeFailureStub.lastDrag, command)
      XCTAssertEqual(response.error?.message, "forced private synthesis failure", command)
    }
  }

  func testSimulatorScrollSamplesPreserveEndpointsAndCubicTiming() {
    let samples = Self.simulatorScrollSamples(
      from: CGPoint(x: 100, y: 680), to: CGPoint(x: 100, y: 200), durationMs: 400
    )
    XCTAssertEqual(samples.count, 25)
    XCTAssertEqual(samples.first?["y"]?.doubleValue, 680)
    XCTAssertEqual(samples.first?["offsetMs"]?.doubleValue, 0)
    XCTAssertEqual(samples[12]["y"]?.doubleValue, 260)
    XCTAssertEqual(samples[12]["offsetMs"]?.doubleValue, 200)
    XCTAssertEqual(samples.last?["y"]?.doubleValue, 200)
    XCTAssertEqual(samples.last?["offsetMs"]?.doubleValue, 400)
    XCTAssertTrue(samples.allSatisfy { $0["x"]?.doubleValue == 100 })
  }
#endif

  @MainActor
  func testCoordinateDragPreservesFrame() throws {
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let referenceFrame = app.frame
    XCTAssertFalse(referenceFrame.isEmpty)
    let command = try runnerCommandFixture(
      """
      {"command":"drag","commandId":"coordinate-drag","x":160,"y":150,"x2":40,"y2":150}
      """
    )

    let response = try executeOnMainPrepared(command: command, activeApp: app)

    XCTAssertTrue(response.ok)
    XCTAssertEqual(response.data?.message, "dragged")
    XCTAssertEqual(response.data?.x, 160)
    XCTAssertEqual(response.data?.y, 150)
    XCTAssertEqual(response.data?.x2, 40)
    XCTAssertEqual(response.data?.y2, 150)
    XCTAssertEqual(response.data?.referenceWidth, Double(referenceFrame.width))
    XCTAssertEqual(response.data?.referenceHeight, Double(referenceFrame.height))
  }

  /// A fast-swipe planned gesture refused before its record reached XCTest sent nothing: on a healthy
  /// tree too, it reports the typed not-dispatched code with the synthesis hint, and no XCTest drag
  /// replaces it.
  @MainActor
  func testFastSwipePlannedGestureRefusedBeforeDispatchIsNotDispatched() throws {
    let response = try flingWithFailingSynthesis(dispatchedBeforeFailing: false)

    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.synthesizedGestureNotDispatched)
    XCTAssertEqual(response.error?.message, "forced private synthesis failure")
    XCTAssertEqual(
      response.error?.hint,
      "Private XCTest event synthesis is required for AX-free coordinate drag on iOS; update Xcode if this persists."
    )
  }

  /// One that failed after its record reached XCTest may have run: it reports the unknown outcome.
  @MainActor
  func testFastSwipePlannedGestureFailingAfterDispatchIsUnknown() throws {
    let response = try flingWithFailingSynthesis(dispatchedBeforeFailing: true)

    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.synthesizedGestureOutcomeUnknown)
  }

  /// A scroll whose synthesized drag was refused before hand-off (RunnerCreateEventRecord) sent
  /// nothing, so it answers the not-dispatched code.
  @MainActor
  func testScrollDragRefusedBeforeHandOffIsNotDispatched() throws {
    let response = try flingWithFailingSynthesis(
      dispatchedBeforeFailing: false,
      command: #"{"command":"scroll","commandId":"scroll-refused-synthesis","direction":"down"}"#
    )

    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.synthesizedGestureNotDispatched)
  }

  @MainActor
  func testRefreshSynthesisReceivesTheUncoveredPull() throws {
    _ = try flingWithFailingSynthesis(
      dispatchedBeforeFailing: false,
      command: """
      {"command":"scroll","commandId":"refresh","direction":"up","pixels":320,
       "scrollContainerRect":{"x":0,"y":300,"width":300,"height":500},
       "scrollStartOccluders":[{"x":0,"y":300,"width":300,"height":80}]}
      """
    )
    let drag = try XCTUnwrap(RunnerSynthesizedSwipeFailureStub.lastDrag)
    XCTAssertGreaterThan(drag.start.y, 380)
    XCTAssertLessThan(drag.end.y, 800)
    XCTAssertGreaterThan(drag.end.y, drag.start.y)
  }

  @MainActor
  private func flingWithFailingSynthesis(
    dispatchedBeforeFailing: Bool,
    command json: String? = nil
  ) throws -> Response {
    RunnerSynthesizedSwipeFailureStub.lastDrag = nil
    RunnerSynthesizedSwipeFailureStub.dispatchedBeforeFailing = dispatchedBeforeFailing
    let selector = NSSelectorFromString(
      "synthesizeDragWithApplication:resolvedWindow:interfaceOrientation:drag:dispatched:"
    )
    let target = try XCTUnwrap(class_getClassMethod(RunnerSynthesizedGesture.self, selector))
    let stub = try XCTUnwrap(class_getClassMethod(RunnerSynthesizedSwipeFailureStub.self, selector))
    let original = method_setImplementation(target, method_getImplementation(stub))
    app.launch()
    mainOwned.app = app
    mainOwned.accessibilityHealth = .healthy
    defer {
      method_setImplementation(target, original)
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let command = try runnerCommandFixture(json ??
      """
      {"command":"gesture","commandId":"gesture-fling-failing-synthesis","gesturePlan":{"topology":"single","intent":"fling","executionProfile":"endpoint-hold","durationMs":100,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":160,"y":150}},{"offsetMs":100,"point":{"x":40,"y":150}}]}]}}
      """
    )
    return try executeOnMainPrepared(command: command, activeApp: app)
  }
#endif
}
#endif
