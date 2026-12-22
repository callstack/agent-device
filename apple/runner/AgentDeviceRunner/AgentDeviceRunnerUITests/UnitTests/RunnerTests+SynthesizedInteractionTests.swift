import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
import ObjectiveC.runtime

/// Stands in for XCTest on an app tree it cannot serialize (a React Native feed at accessibility
/// depth 62 or more): the windows query finds no window and every element frame, the application's
/// included, reads as null after recording an issue on the running test, as XCTest does. The issue
/// uses an XCTest wording the runner does not mute, so an unheld read fails the test the way an
/// unmuted issue ends the runner test.
private final class RunnerUnserializableTreeStub: NSObject {
  /// Each element frame read costs XCTest's retries on such a tree, about 2 s each.
  static var frameReads = 0
  /// The running test, which receives the issue XCTest records when it cannot snapshot the app: an
  /// unheld read fails the test the way it ends the runner in production.
  static weak var recordingTest: XCTestCase?
  @objc var allElementsBoundByIndex: [XCUIElement] { [] }
  @objc var frame: CGRect {
    Self.frameReads += 1
    Self.recordingTest?.record(
      XCTIssue(type: .assertionFailure, compactDescription: "No element snapshot found for Application 'stub'")
    )
    return .null
  }
}

/// Counts XCTest coordinate presses and press-and-drags without performing them.
private final class RunnerCoordinatePressCounter: NSObject {
  static var presses = 0
  static var drags = 0
  @objc(pressForDuration:)
  func press(forDuration duration: TimeInterval) {
    Self.presses += 1
  }
  @objc(pressForDuration:thenDragToCoordinate:)
  func press(forDuration duration: TimeInterval, thenDragTo coordinate: XCUICoordinate) {
    Self.drags += 1
  }
}

/// Answers no window for the windows query and every other query as XCTest does: the shape of a
/// tree whose windows XCTest cannot serialize while the text input queries still answer.
private final class RunnerWindowlessQueryStub: NSObject {
  static var original: IMP?
  @objc var allElementsBoundByIndex: [XCUIElement] {
    let query = unsafeBitCast(self, to: XCUIElementQuery.self)
    if query.debugDescription.contains("Window") { return [] }
    typealias Getter = @convention(c) (AnyObject, Selector) -> [XCUIElement]
    guard let original = Self.original else { return [] }
    return unsafeBitCast(original, to: Getter.self)(query, #selector(getter: XCUIElementQuery.allElementsBoundByIndex))
  }
}

/// Fails every synthesized gesture, after or before handing its events to XCTest.
private final class RunnerSynthesisFailureStub: NSObject {
  static var dispatchedBeforeFailing = true
  static var calls = 0
  @objc(synthesizeGestureWithApplication:resolvedWindow:interfaceOrientation:pointerSamples:dispatched:)
  class func synthesizeGesture(
    _ app: AnyObject,
    resolvedWindow: AnyObject?,
    interfaceOrientation: Int,
    pointerSamples: [[[String: NSNumber]]],
    dispatched: UnsafeMutablePointer<ObjCBool>?
  ) -> String? {
    calls += 1
    dispatched?.pointee = ObjCBool(dispatchedBeforeFailing)
    return "stubbed synthesis failure"
  }
}

/// Counts XCTest coordinate taps without performing them.
final class RunnerCoordinateTapCounter: NSObject {
  static var taps = 0
  @objc func tap() {
    Self.taps += 1
  }
}

/// Answers like the runner process's `UIScreen` in iPad compatibility mode, which the generated runner
/// app (no launch screen) can run in: 768x1024 whatever the device (#4091). It replaces the getters a
/// runner-process screen read takes: `bounds`, and `nativeBounds` over `nativeScale`.
private final class RunnerCompatibilityModeScreenStub: NSObject {
  @objc var bounds: CGRect { CGRect(x: 0, y: 0, width: 768, height: 1024) }
  @objc var nativeBounds: CGRect { CGRect(x: 0, y: 0, width: 1536, height: 2048) }
  @objc var nativeScale: CGFloat { 2 }
}

/// Physical iOS can expose no usable accessibility frame for the system application.
private final class RunnerUnreadableSystemApplicationStub: NSObject {
  @objc class func systemApplication() -> AnyObject? { nil }
}

extension RunnerTests {
  /// Installs `RunnerUnreadableSystemApplicationStub` on AXRuntime's `AXElement` until the returned
  /// closure restores it.
  private func simulateUnreadableSystemApplication() throws -> () -> Void {
    _ = dlopen("/System/Library/PrivateFrameworks/AXRuntime.framework/AXRuntime", RTLD_NOW)
    let element: AnyClass = try XCTUnwrap(NSClassFromString("AXElement"))
    let selector = NSSelectorFromString("systemApplication")
    let target = try XCTUnwrap(class_getClassMethod(element, selector))
    let stub = try XCTUnwrap(class_getClassMethod(RunnerUnreadableSystemApplicationStub.self, selector))
    let original = method_setImplementation(target, method_getImplementation(stub))
    return { method_setImplementation(target, original) }
  }

  func simulateUnreadableDisplay() throws -> () -> Void {
    try overrideSoleScreenValues(["scale": NSNumber(value: 0)])
  }

  func overrideSoleScreenValues(
    _ values: [String: AnyObject], didRead: @escaping (String) -> Void = { _ in }
  ) throws -> () -> Void {
    let selector = #selector(NSObject.value(forKey:))
    let inherited = try XCTUnwrap(class_getInstanceMethod(XCUIScreen.self, selector))
    class_addMethod(XCUIScreen.self, selector, method_getImplementation(inherited), method_getTypeEncoding(inherited))
    let target = try XCTUnwrap(class_getInstanceMethod(XCUIScreen.self, selector))
    let original = method_getImplementation(target)
    typealias ReadValue = @convention(c) (AnyObject, Selector, NSString) -> AnyObject?
    let readValue = unsafeBitCast(original, to: ReadValue.self)
    let read: @convention(block) (AnyObject, NSString) -> AnyObject? = { screen, key in
      didRead(key as String)
      if let value = values[key as String] { return value }
      return readValue(screen, selector, key)
    }
    let replacement = imp_implementationWithBlock(read)
    method_setImplementation(target, replacement)
    return {
      method_setImplementation(target, original)
      imp_removeBlock(replacement)
    }
  }

  /// Sets the requested orientation and waits for the host app's interface to follow.
  @MainActor
  private func rotateHostApp(landscape: Bool) throws -> () -> Void {
    XCUIDevice.shared.orientation = landscape ? .landscapeLeft : .portrait
    let restore = { XCUIDevice.shared.orientation = .portrait }
    let expected = landscape
      ? [RunnerInterfaceOrientation.landscapeLeft, RunnerInterfaceOrientation.landscapeRight]
      : [RunnerInterfaceOrientation.portrait]
    let deadline = Date().addingTimeInterval(5)
    while !expected.contains(Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app))),
      Date() < deadline
    {
      RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
    let turned = expected.contains(Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app)))
    if !turned { restore() }
    _ = try XCTUnwrap(turned ? true : nil, "the host app did not follow the requested orientation")
    return restore
  }

  /// The state the unreadable-display tap tests start from: the host app launched (turned to landscape when
  /// asked), a tap context on its resolved window (measured at `windowFrame` when given) or, when
  /// the window query is rejected, an unserializable tree and no context, and XCTest's display
  /// read failing with no kept size. The returned cleanup undoes every step.
  @MainActor
  private func launchWithUnreadableDisplay(
    landscape: Bool,
    windowFrame: CGRect? = nil,
    windowQueryRejected: Bool = false
  ) throws -> (context: SynthesizedCoordinateContext?, cleanup: () -> Void) {
    var cleanups: [() -> Void] = []
    let cleanup = { for step in cleanups.reversed() { step() } }
    do {
      app.launch()
      mainOwned.app = app
      cleanups.append {
        self.invalidateCachedTarget(reason: "unit_test_cleanup")
        self.app.terminate()
      }
      cleanups.append(try rotateHostApp(landscape: landscape))
      var context: SynthesizedCoordinateContext?
      if !windowQueryRejected {
        let resolved = try XCTUnwrap(resolveRunnerWindowElement(app: app))
        context = try XCTUnwrap(
          SynthesizedCoordinateContext(
            validating: surfaceGeometry(windowFrame: windowFrame ?? resolved.frame, app: app),
            windowSource: .resolved(resolved.window, fillsSoleScreen: false),
            accessibilityHealth: .healthy
          )
        )
      }
      cleanups.append(try simulateUnreadableDisplay())
      if windowQueryRejected { cleanups.append(try simulateUnserializableAppTree()) }
      // An earlier gesture may have kept a successful read; this one must reach XCTest.
      mainOwned.soleDisplayPortraitSize = nil
      return (context, cleanup)
    } catch {
      cleanup()
      throw error
    }
  }

  /// Installs `RunnerCompatibilityModeScreenStub` until the returned closure restores UIKit.
  private func simulateCompatibilityModeScreen() throws -> () -> Void {
    let getters = [
      #selector(getter: UIScreen.bounds),
      #selector(getter: UIScreen.nativeBounds),
      #selector(getter: UIScreen.nativeScale),
    ]
    let resolved = try getters.map { getter in
      (
        try XCTUnwrap(class_getInstanceMethod(UIScreen.self, getter)),
        try XCTUnwrap(class_getInstanceMethod(RunnerCompatibilityModeScreenStub.self, getter))
      )
    }
    let originals = resolved.map { target, stub in
      (target, method_setImplementation(target, method_getImplementation(stub)))
    }
    return {
      for (method, original) in originals.reversed() { method_setImplementation(method, original) }
    }
  }

  /// Installs `RunnerUnserializableTreeStub` until the returned closure restores XCTest.
  func simulateUnserializableAppTree(framesReadable: Bool = false) throws -> () -> Void {
    var swaps: [(Method?, Method?)] = [
      (class_getInstanceMethod(XCUIElementQuery.self, #selector(getter: XCUIElementQuery.allElementsBoundByIndex)),
       class_getInstanceMethod(RunnerUnserializableTreeStub.self, #selector(getter: RunnerUnserializableTreeStub.allElementsBoundByIndex))),
    ]
    if !framesReadable {
      swaps.append(
        (class_getInstanceMethod(XCUIElement.self, #selector(getter: XCUIElement.frame)),
         class_getInstanceMethod(RunnerUnserializableTreeStub.self, #selector(getter: RunnerUnserializableTreeStub.frame)))
      )
    }
    swaps += [
      (class_getInstanceMethod(XCUICoordinate.self, #selector(XCUICoordinate.press(forDuration:))),
       class_getInstanceMethod(RunnerCoordinatePressCounter.self, #selector(RunnerCoordinatePressCounter.press(forDuration:)))),
      (class_getInstanceMethod(XCUICoordinate.self, #selector(XCUICoordinate.press(forDuration:thenDragTo:))),
       class_getInstanceMethod(
         RunnerCoordinatePressCounter.self,
         #selector(RunnerCoordinatePressCounter.press(forDuration:thenDragTo:))
       )),
      (class_getInstanceMethod(XCUICoordinate.self, #selector(XCUICoordinate.tap)),
       class_getInstanceMethod(RunnerCoordinateTapCounter.self, #selector(RunnerCoordinateTapCounter.tap))),
    ]
    let resolved = try swaps.map { (try XCTUnwrap($0.0), try XCTUnwrap($0.1)) }
    let originals = resolved.map { target, stub in
      (target, method_setImplementation(target, method_getImplementation(stub)))
    }
    RunnerCoordinatePressCounter.presses = 0
    RunnerCoordinatePressCounter.drags = 0
    RunnerCoordinateTapCounter.taps = 0
    RunnerUnserializableTreeStub.frameReads = 0
    RunnerUnserializableTreeStub.recordingTest = self
    return {
      RunnerUnserializableTreeStub.recordingTest = nil
      for (method, original) in originals.reversed() { method_setImplementation(method, original) }
    }
  }

  /// A long press whose synthesis failed after its events reached XCTest may have run, so it reports
  /// an unknown outcome and no XCTest press repeats it.
  @MainActor
  func testLongPressSynthesisFailingAfterDispatchIsUnknownAndNeverRepeated() throws {
    let (response, presses) = try longPressWithFailingSynthesis(dispatchedBeforeFailing: true, health: .healthy)

    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.synthesizedGestureOutcomeUnknown)
    XCTAssertEqual(presses, 0, "no XCTest press repeats a gesture that may have run")
  }

  /// A sequence step whose synthesis failed after hand-off reports the same unknown code as the
  /// standalone command, keeps its gesture window, and stops the sequence: no XCTest press,
  /// and the next step never runs.
  @MainActor
  func testSequenceLongPressFailingAfterDispatchReportsTheUnknownCodeAndStops() throws {
    let (response, presses) = try longPressWithFailingSynthesis(
      dispatchedBeforeFailing: true,
      health: .healthy,
      command: #"{"command":"sequence","commandId":"failing-synthesis-sequence","steps":[{"kind":"longPress","x":40,"y":200,"durationMs":300},{"kind":"longPress","x":80,"y":200,"durationMs":300}]}"#
    )

    XCTAssertEqual(response.data?.completedSteps, 0)
    XCTAssertEqual(response.data?.failedStepIndex, 0)
    let steps = response.data?.sequenceResults ?? []
    XCTAssertEqual(steps.count, 1, "the step after the failure has no result")
    let step = try XCTUnwrap(steps.first)
    XCTAssertFalse(step.ok)
    XCTAssertEqual(step.errorCode, RunnerWireErrorCode.synthesizedGestureOutcomeUnknown)
    let start = try XCTUnwrap(step.gestureStartUptimeMs)
    let end = try XCTUnwrap(step.gestureEndUptimeMs)
    XCTAssertLessThanOrEqual(start, end)
    XCTAssertEqual(RunnerSynthesisFailureStub.calls, 1, "the second step is never synthesized")
    XCTAssertEqual(presses, 0, "and never pressed through XCTest")
  }

  /// A sequence long-press step refused before its events reached XCTest reports the same
  /// not-dispatched code as the standalone command, whether or not an earlier step ran, and on a
  /// healthy tree no XCTest press replaces it. The host reads the sequence as sent nothing only when
  /// no earlier step ran.
  @MainActor
  func testSequenceLongPressRefusedBeforeDispatchIsNotDispatched() throws {
    for (steps, failedIndex) in [
      (#"[{"kind":"longPress","x":40,"y":200,"durationMs":300}]"#, 0),
      (#"[{"kind":"tap","x":40,"y":200},{"kind":"longPress","x":40,"y":200,"durationMs":300}]"#, 1),
    ] {
      let (response, presses) = try longPressWithFailingSynthesis(
        dispatchedBeforeFailing: false,
        health: .healthy,
        command: #"{"command":"sequence","commandId":"refused-synthesis-sequence-\#(failedIndex)","steps":\#(steps)}"#
      )

      XCTAssertEqual(response.data?.completedSteps, failedIndex)
      XCTAssertEqual(response.data?.failedStepIndex, failedIndex)
      let step = try XCTUnwrap(response.data?.sequenceResults?.last)
      XCTAssertEqual(step.errorCode, RunnerWireErrorCode.synthesizedGestureNotDispatched)
      XCTAssertEqual(presses, 0)
    }
  }

  /// One refused before its events reached XCTest sent nothing, and says so with the synthesis
  /// hint: on a healthy tree too, no XCTest press replaces it.
  @MainActor
  func testLongPressSynthesisRefusedBeforeDispatchIsNotDispatched() throws {
    let (response, presses) = try longPressWithFailingSynthesis(dispatchedBeforeFailing: false, health: .healthy)

    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.synthesizedGestureNotDispatched)
    XCTAssertNotNil(response.error?.hint)
    XCTAssertEqual(presses, 0)
  }

  /// A sampled planned gesture that the synthesis refused before hand-off sent nothing, and says so.
  @MainActor
  func testSampledPlannedGestureRefusedBeforeHandOffIsNotDispatched() throws {
    let (response, presses) = try longPressWithFailingSynthesis(
      dispatchedBeforeFailing: false,
      health: .unavailable,
      command: #"{"command":"gesture","commandId":"sampled-pan-refused","gesturePlan":{"topology":"single","intent":"pan","executionProfile":"timed-pan","durationMs":500,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":160,"y":150}},{"offsetMs":250,"point":{"x":100,"y":150}},{"offsetMs":500,"point":{"x":40,"y":150}}]}]}}"#
    )

    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.synthesizedGestureNotDispatched)
    XCTAssertEqual(presses, 0)
  }

  /// The sampled arm maps only the synthesis's own pre-hand-off refusal to the not-dispatched code.
  /// A platform refusal, such as tvOS and macOS answer for a sampled plan, keeps
  /// UNSUPPORTED_OPERATION.
  func testSampledPlannedGestureResponseKeepsEachRefusalsCode() throws {
    let plan = try XCTUnwrap(try runnerCommandFixture(#"{"command":"gesture","commandId":"sampled-pan-refused","gesturePlan":{"topology":"single","intent":"pan","executionProfile":"timed-pan","durationMs":500,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":160,"y":150}},{"offsetMs":250,"point":{"x":100,"y":150}},{"offsetMs":500,"point":{"x":40,"y":150}}]}]}}"#).gesturePlan)
    let timing = (gestureStartUptimeMs: 0.0, gestureEndUptimeMs: 1.0)

    let platform = plannedGestureResponse(
      plan: plan,
      timing: timing,
      outcome: .unsupported(message: "multi-touch gestures are not supported on tvOS", hint: "tvOS has no touch input")
    )
    XCTAssertEqual(platform.error?.code, "UNSUPPORTED_OPERATION")
    let notDispatched = plannedGestureResponse(
      plan: plan,
      timing: timing,
      outcome: .notDispatched(message: "synthesis refused", hint: nil)
    )
    XCTAssertEqual(notDispatched.error?.code, RunnerWireErrorCode.synthesizedGestureNotDispatched)
  }

  /// The real synthesis reports nothing dispatched when it fails while building its record.
  /// A device's back fling is synthesized on the booked route, so even on a tree XCTest cannot
  /// serialize it presses no XCTest coordinate, which would raise and end the runner (#4221).
  @MainActor
  func testDeviceBackFlingOnAnUnserializableTreeIsSynthesizedWithoutAnXCTestPress() throws {
    app.launch()
    mainOwned.app = app
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let context = try XCTUnwrap(
      try synthesizedCoordinateContext(app: app),
      "the sole-screen route books a context on an unserializable tree"
    )
    XCTAssertTrue(context.treeUnreadable)

    guard case .ready(let fling) = try prepareDeviceBackFling(app: app, context: context) else {
      return XCTFail("the fling must resolve on the booked route")
    }
    let dispatch = try fling()

    guard case .sent = dispatch else {
      return XCTFail("the fling must be synthesized on the booked route: \(dispatch)")
    }
    XCTAssertEqual(RunnerCoordinatePressCounter.presses, 0)
    XCTAssertEqual(RunnerCoordinatePressCounter.drags, 0, "the XCTest press-and-drag never ran")
  }

  /// On a readable tree the device back fling does all its tree and window reads while it is prepared,
  /// so the fling itself, which runs after the just-before sample, queries no windows and presses no
  /// XCTest coordinate.
  @MainActor
  func testDeviceBackFlingOnAReadableTreeQueriesNoWindowsWhileItFlings() throws {
    app.launch()
    mainOwned.app = app
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let context = try XCTUnwrap(try synthesizedCoordinateContext(app: app))
    guard !context.treeUnreadable else { return XCTFail("the fixture tree must be readable") }
    guard case .ready(let fling) = try prepareDeviceBackFling(app: app, context: context) else {
      return XCTFail("a readable tree resolves the fling")
    }
    let (dispatch, queries) = try countingElementQueries { try fling() }
    guard case .sent = dispatch else { return XCTFail("the fling must be sent") }

    XCTAssertEqual(queries, 0, "no windows query runs inside the gap")
  }

  /// A synthesis that fails before its record is handed to XCTest touched nothing; one that fails
  /// after may have run.
  func testSynthesisFailureMapsByWhetherTheRecordWasDispatched() {
    guard case .sent = TouchDispatch(synthesisFailure: nil, dispatched: true) else {
      return XCTFail("no failure is a sent gesture")
    }
    guard case .notSent = TouchDispatch(synthesisFailure: "no pointer path", dispatched: false) else {
      return XCTFail("a failure before dispatch touched nothing")
    }
    guard case .interrupted = TouchDispatch(synthesisFailure: "synthesis failed", dispatched: true) else {
      return XCTFail("a failure after dispatch may have run")
    }
  }

  @MainActor
  func testSynthesizedGestureWithAnEmptyPointerPathDispatchesNothing() throws {
    app.launch()
    defer { app.terminate() }
    var dispatched: ObjCBool = true

    let failure = RunnerSynthesizedGesture.synthesizeGesture(
      withApplication: app,
      resolvedWindow: nil,
      interfaceOrientation: 1,
      pointerSamples: [[]],
      dispatched: &dispatched
    )

    XCTAssertNotNil(failure)
    XCTAssertFalse(dispatched.boolValue)
  }

  func testSynthesizedGestureOutcomeThrowsOnlyAfterDispatch() throws {
    guard case .performed = try Self.synthesizedGestureOutcome(failure: nil, dispatched: true, refusalHint: "") else {
      return XCTFail("no failure is performed")
    }
    guard case .notDispatched = try Self.synthesizedGestureOutcome(failure: "x", dispatched: false, refusalHint: "") else {
      return XCTFail("a failure before dispatch is a not-dispatched refusal")
    }
    XCTAssertThrowsError(try Self.synthesizedGestureOutcome(failure: "x", dispatched: true, refusalHint: "")) {
      XCTAssertTrue($0 is RunnerGestureOutcomeUnknown)
    }
  }

  @MainActor
  private func longPressWithFailingSynthesis(
    dispatchedBeforeFailing: Bool,
    health: RunnerAccessibilityHealth,
    command: String = #"{"command":"longPress","commandId":"failing-synthesis-long-press","x":40,"y":200,"durationMs":300}"#
  ) throws -> (Response, presses: Int) {
    app.launch()
    mainOwned.app = app
    mainOwned.accessibilityHealth = health
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    RunnerSynthesisFailureStub.dispatchedBeforeFailing = dispatchedBeforeFailing
    RunnerSynthesisFailureStub.calls = 0
    let swaps: [(Method, Method)] = [
      (try XCTUnwrap(class_getClassMethod(
        RunnerSynthesizedGesture.self,
        NSSelectorFromString("synthesizeGestureWithApplication:resolvedWindow:interfaceOrientation:pointerSamples:dispatched:")
      )), try XCTUnwrap(class_getClassMethod(
        RunnerSynthesisFailureStub.self,
        #selector(RunnerSynthesisFailureStub.synthesizeGesture(_:resolvedWindow:interfaceOrientation:pointerSamples:dispatched:))
      ))),
      (try XCTUnwrap(class_getInstanceMethod(XCUICoordinate.self, #selector(XCUICoordinate.press(forDuration:)))),
       try XCTUnwrap(class_getInstanceMethod(
         RunnerCoordinatePressCounter.self,
         #selector(RunnerCoordinatePressCounter.press(forDuration:))
       ))),
    ]
    let originals = swaps.map { target, stub in (target, method_setImplementation(target, method_getImplementation(stub))) }
    defer { for (method, original) in originals.reversed() { method_setImplementation(method, original) } }
    RunnerCoordinatePressCounter.presses = 0

    let response = try executeOnMainPrepared(command: try runnerCommandFixture(command), activeApp: app)
    return (response, RunnerCoordinatePressCounter.presses)
  }

  /// On a tree XCTest cannot serialize, XCTest's coordinate press reads an infinite app frame and
  /// raises an exception that ends the runner test. A long press needs no tree: when the sole-screen
  /// route is open for the app it is synthesized on that screen, and anything else refuses with
  /// `UNSUPPORTED_OPERATION` instead of pressing through the XCTest coordinate.
  @MainActor
  func testLongPressOnAnUnserializableTreeIsSynthesizedOnTheSoleScreen() throws {
    app.launch()
    mainOwned.app = app
    mainOwned.accessibilityHealth = .healthy
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let longPress = try runnerCommandFixture(
      #"{"command":"longPress","commandId":"unserializable-long-press","x":40,"y":40,"durationMs":600}"#
    )
    let pressSeries = try runnerCommandFixture(
      #"{"command":"sequence","commandId":"unserializable-press-series","steps":[{"kind":"longPress","x":40,"y":40,"durationMs":600,"pauseMs":50},{"kind":"longPress","x":40,"y":40,"durationMs":600}]}"#
    )

    let longPressResponse = try executeOnMainPrepared(command: longPress, activeApp: app)
    let longPressCoordinatePresses = RunnerCoordinatePressCounter.presses
    let pressSeriesResponse = try executeOnMainPrepared(command: pressSeries, activeApp: app)

    if soleScreenRouteIsOpen(for: app) {
      XCTAssertTrue(longPressResponse.ok, String(describing: longPressResponse.error))
      XCTAssertEqual(longPressResponse.data?.message, "long pressed")
      XCTAssertTrue(pressSeriesResponse.ok, String(describing: pressSeriesResponse.error))
      XCTAssertEqual(longPressCoordinatePresses, 0)
      XCTAssertEqual(pressSeriesResponse.data?.completedSteps, 2)
      XCTAssertEqual(RunnerCoordinatePressCounter.presses, 0)
      XCTAssertEqual(RunnerUnserializableTreeStub.frameReads, 0)
      let steps = pressSeriesResponse.data?.sequenceResults ?? []
      XCTAssertEqual(steps.count, 2)
      let holds = [(longPressResponse.data?.gestureStartUptimeMs, longPressResponse.data?.gestureEndUptimeMs)]
        + steps.map { ($0.gestureStartUptimeMs, $0.gestureEndUptimeMs) }
      for (start, end) in holds {
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(end) - XCTUnwrap(start), 600)
      }
    } else {
      XCTAssertFalse(longPressResponse.ok)
      XCTAssertEqual(longPressResponse.error?.code, "UNSUPPORTED_OPERATION")
      XCTAssertEqual(RunnerCoordinatePressCounter.presses, 0)
    }
  }

  /// On a tree XCTest cannot serialize, an XCTest coordinate tap fails to snapshot the application,
  /// and the infinite point that leaves raises an exception that ends the runner test. An internal
  /// tap at a screen point (a text entry focus tap) is synthesized instead, whatever health the
  /// runner last recorded, and never reaches the XCTest coordinate.
  @MainActor
  func testScreenPointTapOnAnUnserializableTreeNeverReachesTheXCTestCoordinate() throws {
    app.launch()
    mainOwned.app = app
    mainOwned.accessibilityHealth = .unknown
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }

    if soleScreenRouteIsOpen(for: app) {
      guard case .performed = try tapAt(app: app, x: 40, y: 40) else {
        return XCTFail("a screen point tap on an unserializable tree must be synthesized")
      }
    } else {
      XCTAssertThrowsError(try tapAt(app: app, x: 40, y: 40))
    }

    XCTAssertEqual(RunnerCoordinateTapCounter.taps, 0)
  }

  /// Every other XCUICoordinate gesture anchors through the same gate: a double tap, a long press
  /// fallback, a drag, and the app-switcher swipe refuse on a tree that answers no window
  /// instead of building a coordinate from the application XCTest cannot snapshot.
  @MainActor
  func testEveryXCTestCoordinateGestureRefusesAnUnserializableTree() throws {
    app.launch()
    mainOwned.app = app
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }

    let refusals: [(String, () throws -> Void)] = [
      ("doubleTap", { _ = try self.doubleTapAt(app: self.app, x: 40, y: 40) }),
      ("longPress", { _ = try self.longPressAt(app: self.app, x: 40, y: 40, duration: 0.5) }),
      ("drag", { _ = try self.dragAt(app: self.app, x: 40, y: 40, x2: 80, y2: 80, holdDuration: 0.1) }),
      ("appSwitcher", { try self.performAppSwitcherGesture(app: self.app) }),
      ("touchFrame", { _ = try self.resolvedTouchVisualizationFrame(app: self.app, x: 40, y: 40) }),
    ]
    let failureCountBefore = currentXCTestFailureCount()
    defer { XCTAssertFalse(didRecordXCTestFailure(since: failureCountBefore)) }
    for (name, gesture) in refusals {
      XCTAssertThrowsError(try gesture(), name) { error in
        XCTAssertEqual((error as? RunnerUnsupportedOperationRefusal)?.kind, .coordinate, "\(name): \(error)")
        XCTAssertNotNil((error as? RunnerUnsupportedOperationRefusal)?.hint, name)
      }
    }
    XCTAssertEqual(RunnerCoordinatePressCounter.presses, 0)
    XCTAssertEqual(RunnerCoordinateTapCounter.taps, 0)
  }

  /// No window is not proof of an unreadable tree: where the app's own frame still reads, an XCTest
  /// coordinate gesture keeps its app-origin anchor, as before the gate.
  @MainActor
  func testCoordinateGestureOnAWindowlessTreeWhoseFrameReadsKeepsItsAppAnchor() throws {
    app.launch()
    mainOwned.app = app
    let restoreXCTest = try simulateUnserializableAppTree(framesReadable: true)
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }

    _ = try longPressAt(app: app, x: 40, y: 40, duration: 0.5)

    XCTAssertEqual(RunnerCoordinatePressCounter.presses, 1)
  }

  /// A coordinate gesture refused inside a sequence is that step's outcome: the step before it keeps
  /// its result, and the command reports the refused step instead of failing as a whole.
  @MainActor
  func testRefusedSequenceStepKeepsEarlierStepResultsAndReportsTheCodedRefusal() throws {
    app.launch()
    mainOwned.app = app
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    try XCTSkipUnless(soleScreenRouteIsOpen(for: app), "the sole-screen route is closed on this device")
    let sequence = try runnerCommandFixture(
      #"{"command":"sequence","commandId":"refused-sequence-step","steps":[{"kind":"tap","x":40,"y":40,"synthesized":true},{"kind":"doubleTap","x":40,"y":40}]}"#
    )
    let failureCountBefore = currentXCTestFailureCount()

    let response = try executeOnMainPrepared(command: sequence, activeApp: app)

    XCTAssertFalse(didRecordXCTestFailure(since: failureCountBefore))
    XCTAssertEqual(response.data?.completedSteps, 1)
    XCTAssertEqual(response.data?.failedStepIndex, 1)
    let steps = response.data?.sequenceResults ?? []
    XCTAssertEqual(steps.count, 2)
    XCTAssertEqual(steps.first?.ok, true)
    XCTAssertEqual(steps.last?.ok, false)
    XCTAssertEqual(steps.last?.errorCode, "UNSUPPORTED_OPERATION")
    XCTAssertNotNil(steps.last?.errorHint)
    XCTAssertEqual(RunnerCoordinateTapCounter.taps, 0)
  }

  /// `press x y --double-tap` sends a one-step doubleTap sequence with no synthesized context, so its
  /// touch frame is the first tree read of the command. That read is held and refused as the first
  /// step's coded outcome, with nothing dispatched and no XCTest failure recorded.
  @MainActor
  func testOneStepDoubleTapSequenceOnAnUnserializableTreeFailsItsFirstStepWithoutAnXCTestFailure() throws {
    app.launch()
    mainOwned.app = app
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let sequence = try runnerCommandFixture(
      #"{"command":"sequence","commandId":"one-step-double-tap","steps":[{"kind":"doubleTap","x":40,"y":40}]}"#
    )
    let failureCountBefore = currentXCTestFailureCount()

    let response = try executeOnMainPrepared(command: sequence, activeApp: app)

    XCTAssertFalse(didRecordXCTestFailure(since: failureCountBefore))
    XCTAssertGreaterThan(RunnerUnserializableTreeStub.frameReads, 0)
    XCTAssertEqual(response.data?.completedSteps, 0)
    XCTAssertEqual(response.data?.failedStepIndex, 0)
    XCTAssertEqual(response.data?.sequenceResults?.first?.errorCode, "UNSUPPORTED_OPERATION")
    XCTAssertNotNil(response.data?.sequenceResults?.first?.errorHint)
    XCTAssertEqual(RunnerCoordinateTapCounter.taps, 0)
  }

  /// A read that is not a coordinate gesture keeps its answer on a tree XCTest cannot snapshot: the
  /// window frame and the snapshot viewport read the held app frame, empty here, and neither throws
  /// the coordinate-gesture refusal or records an issue.
  @MainActor
  func testNonGestureWindowReadsOnAnUnserializableTreeKeepTheirAnswerWithoutTheGestureRefusal() throws {
    app.launch()
    mainOwned.app = app
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let failureCountBefore = currentXCTestFailureCount()

    XCTAssertEqual(try onScreenWindowFrame(app: app), .zero)
    XCTAssertNoThrow(try safeSnapshotViewport(app: app, readingOrientation: false))

    XCTAssertFalse(didRecordXCTestFailure(since: failureCountBefore))
  }

#if targetEnvironment(simulator)
  /// A refused coordinate tap answers `UNSUPPORTED_OPERATION` with a hint, not an uncoded failure:
  /// the daemon surfaces the code, and the runner stays up.
  @MainActor
  func testRefusedCoordinateTapAnswersACodedUnsupportedOperationWithAHint() throws {
    let restoreHIDTap = try makeSimulatorHIDTapUnavailable()
    defer { restoreHIDTap() }
    app.launch()
    mainOwned.app = app
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let tap = try runnerCommandFixture(#"{"command":"tap","commandId":"refused-coordinate-tap","x":40,"y":40}"#)

    let response = try executeOnMainPrepared(command: tap, activeApp: app)

    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, "UNSUPPORTED_OPERATION")
    XCTAssertNotNil(response.error?.hint)
    XCTAssertEqual(RunnerCoordinateTapCounter.taps, 0)
  }
#endif

  /// With the penalty lapsed and the windows query failing, a probe that still answers an input
  /// carries the fill through the synthesized replacement: one value decides the route, the
  /// replacement guard, and the typing, so no XCTest coordinate is tapped and no refusal follows a
  /// tap.
  @MainActor
  func testCoordinateFillWhoseProbeAnswersAnInputOnAWindowlessTreeCompletesWithoutAnXCTestCoordinate() throws {
    let field = try focusSynthesizedReplacementField()
    defer { tearDownSynthesizedReplacementField() }
    clearSnapshotXCTestChannelPenalty(reason: "test-setup")
    mainOwned.accessibilityHealth = .healthy
    guard soleScreenRouteIsOpen(for: app) else { throw XCTSkip("the sole-screen route is closed on this device") }
    let frame = field.frame
    let restoreXCTest = try simulateWindowlessTree()
    defer { restoreXCTest() }
    let command = try runnerCommandFixture(
      #"{"command":"type","commandId":"windowless-fill","text":"windowless","textEntryMode":"replace","x":\#(frame.midX),"y":\#(frame.midY)}"#
    )
    let failureCountBefore = currentXCTestFailureCount()

    let response = try executeTypeCommand(activeApp: app, command: command)

    let recordedFailure = didRecordXCTestFailure(since: failureCountBefore)
    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(RunnerCoordinateTapCounter.taps, 0)
    XCTAssertFalse(recordedFailure)
    XCTAssertEqual(String(describing: field.value ?? ""), "windowless")
  }

  /// Windows answer nothing, every other query answers, and the XCTest coordinate tap is counted.
  private func simulateWindowlessTree() throws -> () -> Void {
    let query = try XCTUnwrap(class_getInstanceMethod(XCUIElementQuery.self, #selector(getter: XCUIElementQuery.allElementsBoundByIndex)))
    let stub = try XCTUnwrap(class_getInstanceMethod(RunnerWindowlessQueryStub.self, #selector(getter: RunnerWindowlessQueryStub.allElementsBoundByIndex)))
    let tap = try XCTUnwrap(class_getInstanceMethod(XCUICoordinate.self, #selector(XCUICoordinate.tap)))
    let tapStub = try XCTUnwrap(class_getInstanceMethod(RunnerCoordinateTapCounter.self, #selector(RunnerCoordinateTapCounter.tap)))
    RunnerWindowlessQueryStub.original = method_getImplementation(query)
    let originalQuery = method_setImplementation(query, method_getImplementation(stub))
    let originalTap = method_setImplementation(tap, method_getImplementation(tapStub))
    RunnerCoordinateTapCounter.taps = 0
    return {
      method_setImplementation(tap, originalTap)
      method_setImplementation(query, originalQuery)
    }
  }

  /// The penalty clock lapses while a tree stays unreadable to XCTest, and a coordinate `fill` then
  /// used to take the XCTest focus route, whose coordinate tap raised the exception that ends the
  /// runner. With no penalty on record the fill reads the tree itself and refuses with the typed
  /// probe reason (the probe's own tree read is blinded), dispatching no XCTest coordinate and
  /// recording no XCTest failure.
  @MainActor
  func testCoordinateFillOnAnUnserializableTreeWithoutPenaltyRefusesWithoutAnXCTestCoordinate() throws {
    app.launch()
    mainOwned.app = app
    mainOwned.accessibilityHealth = .healthy
    clearSnapshotXCTestChannelPenalty(reason: "test-setup")
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    try XCTSkipUnless(soleScreenRouteIsOpen(for: app), "the sole-screen route is closed on this device")
    textInputProbeBlindForTesting = true
    defer { textInputProbeBlindForTesting = false }
    let fill = try runnerCommandFixture(
      #"{"command":"type","commandId":"unserializable-fill","text":"hello","textEntryMode":"replace","x":40,"y":40}"#
    )
    let failureCountBefore = currentXCTestFailureCount()

    let response = try executeTypeCommand(activeApp: app, command: fill)

    let recordedFailure = didRecordXCTestFailure(since: failureCountBefore)
    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, "TEXT_INPUT_PROBE_UNAVAILABLE")
    XCTAssertEqual(RunnerCoordinateTapCounter.taps, 0)
    XCTAssertFalse(recordedFailure)
  }

  /// A swipe asks for the gesture viewport before it plans its path. On a tree XCTest cannot
  /// serialize, the app whose sole screen it provably fills answers with that screen, the frame the
  /// planned gesture's record is routed to; anything else keeps requiring a window.
  @MainActor
  func testGestureViewportOnAnUnserializableTreeIsTheSoleScreen() throws {
    app.launch()
    mainOwned.app = app
    let appFrame = app.frame
    let restoreXCTest = try simulateUnserializableAppTree()
    defer {
      restoreXCTest()
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    let command = try runnerCommandFixture(
      #"{"command":"gestureViewport","commandId":"unserializable-gesture-viewport"}"#
    )

    let response = try executeOnMainPrepared(command: command, activeApp: app)

    if soleScreenRouteIsOpen(for: app) {
      XCTAssertTrue(response.ok, String(describing: response.error))
      XCTAssertEqual(response.data?.x, 0)
      XCTAssertEqual(response.data?.y, 0)
      XCTAssertEqual(try XCTUnwrap(response.data?.x2), Double(appFrame.width), accuracy: 0.5)
      XCTAssertEqual(try XCTUnwrap(response.data?.y2), Double(appFrame.height), accuracy: 0.5)
    } else {
      XCTAssertFalse(response.ok)
      XCTAssertEqual(response.error?.message, "Active app interaction viewport is unavailable")
    }
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
  func testSoleScreenReferenceFrameLaysTheScreenInTheAppsOrientation() {
    let portrait = CGSize(width: 402, height: 874)
    for orientation in [RunnerInterfaceOrientation.portrait, RunnerInterfaceOrientation.portraitUpsideDown] {
      XCTAssertEqual(
        Self.soleScreenReferenceFrame(portraitSize: portrait, interfaceOrientation: orientation),
        CGRect(x: 0, y: 0, width: 402, height: 874)
      )
    }
    for orientation in [RunnerInterfaceOrientation.landscapeLeft, RunnerInterfaceOrientation.landscapeRight] {
      XCTAssertEqual(
        Self.soleScreenReferenceFrame(portraitSize: portrait, interfaceOrientation: orientation),
        CGRect(x: 0, y: 0, width: 874, height: 402)
      )
    }
  }

#if os(iOS)
  /// The launched runner host app fills its simulator's only screen, so its window-less gestures
  /// route through that screen on either family. A windowed iPad app is refused the same route — that
  /// case needs an iPad set to Windowed Apps, which the nightly lane does not run; what the rule
  /// refuses here is the closest executable negative: on an iPad, an app that is not the
  /// accessibility primary app has no screen to fill, so naming one would book a tap on another
  /// app's frame. An iPhone keeps the rule by idiom, as before this change.
  @MainActor
  func testSoleScreenDisplayIDIsNamedOnlyForAnAppThatFillsItsScreen() throws {
    app.launch()
    mainOwned.app = app
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    XCTAssertTrue(
      soleScreenRouteIsOpen(for: app),
      "the foreground app fills the simulator's only screen on both families"
    )
    guard UIDevice.current.userInterfaceIdiom != .phone else {
      return
    }

    var screen: AnyObject?
    var displayID: UInt = 0
    let refusal = RunnerResolveSoleScreen(springboard, &screen, &displayID)
    XCTAssertNotNil(refusal, "an iPad app that does not own the screen names no sole screen for its taps")
    XCTAssertNil(screen)
    XCTAssertEqual(displayID, 0)
  }

  @MainActor
  private func unscopedDigitizerBasis(
    app: XCUIApplication, window: CGRect, interfaceOrientation: Int
  ) -> CGRect? {
    digitizerGeometry(app: app, surface: SurfaceGeometry(
      windowOnScreen: SurfaceRect(window), panelNativeSize: nil, orientation: interfaceOrientation
    ))?.digitizerBasis.rect
  }

  /// Physical iOS can report no system application's AX frame while its display is measurable.
  @MainActor
  func testSoleDisplaySizeDoesNotRequireASystemApplicationAccessibilityFrame() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "the rotation basis requires one display")
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    try XCTSkipUnless(soleScreenRouteIsOpen(for: app), "the host app must fill the display")
    let frame = app.frame
    let restoreUIKit = try simulateCompatibilityModeScreen()
    defer { restoreUIKit() }
    let restoreAXRuntime = try simulateUnreadableSystemApplication()
    defer { restoreAXRuntime() }
    mainOwned.soleDisplayPortraitSize = nil
    let screenShort = min(frame.width, frame.height)
    let screenLong = max(frame.width, frame.height)
    let placedWindow = CGRect(x: 40, y: 20, width: screenLong / 2, height: screenShort / 2)
    let measured = try XCTUnwrap(unscopedDigitizerBasis(
      app: app, window: placedWindow, interfaceOrientation: RunnerInterfaceOrientation.landscapeRight
    ))
    XCTAssertEqual(measured.origin, .zero)
    XCTAssertEqual(measured.width, screenLong, accuracy: 0.5)
    XCTAssertEqual(measured.height, screenShort, accuracy: 0.5)
  }

  /// #3899: a synthesized turn swaps the display's side lengths, never a placed window's smaller box.
  /// #4091: the display is the one the launched host app fills, not the runner process's own
  /// `UIScreen`, which the generated runner app (no launch screen) reads in compatibility mode.
  @MainActor
  func testSynthesizedRotationFrameIsTheDisplayNotAPlacedWindow() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    try XCTSkipUnless(soleScreenRouteIsOpen(for: app), "the host app's frame is the display only while it fills it")
    let appFrame = app.frame
    let restoreUIKit = try simulateCompatibilityModeScreen()
    defer { restoreUIKit() }
    let screen = CGSize(
      width: min(appFrame.width, appFrame.height),
      height: max(appFrame.width, appFrame.height)
    )
    let side = min(screen.width, screen.height) / 2
    let placedWindow = CGRect(x: 40, y: 20, width: side, height: side)
    XCTAssertNotEqual(screen, CGSize(width: 768, height: 1024), "the host app must not fill a 768x1024 screen")
    // Portrait and an unknown orientation skip the read; landscape and upside-down read the box.
    let expectations = [
      (RunnerInterfaceOrientation.portraitUpsideDown, screen),
      (RunnerInterfaceOrientation.landscapeRight, CGSize(width: screen.height, height: screen.width)),
    ]
    for (orientation, expected) in expectations {
      let frame = try XCTUnwrap(unscopedDigitizerBasis(app: app, window: placedWindow, interfaceOrientation: orientation))
      XCTAssertEqual(frame.origin, .zero)
      XCTAssertEqual(frame.width, expected.width, accuracy: 0.5)
      XCTAssertEqual(frame.height, expected.height, accuracy: 0.5)
    }
  }

  /// A command keeps its first successful display size and later gestures take it even while the
  /// display read would fail. The next command reads again, because
  /// display scaling can change the size, and a failed read is not kept.
  @MainActor
  func testSoleDisplaySizeIsReadOncePerCommandAndAFailedReadIsNotKept() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    let placedWindow = CGRect(x: 40, y: 20, width: 160, height: 180)
    let landscape = RunnerInterfaceOrientation.landscapeRight
    mainOwned.soleDisplayPortraitSize = nil
    let measured = try XCTUnwrap(unscopedDigitizerBasis(app: app, window: placedWindow, interfaceOrientation: landscape))
    XCTAssertNotEqual(measured, placedWindow)

    let nextCommand = try runnerCommandFixture(#"{"command":"uptime","commandId":"next-command"}"#)
    // Nothing between the install and the restore throws, so the restore always runs.
    let restoreDisplay = try simulateUnreadableDisplay()
    XCTAssertEqual(unscopedDigitizerBasis(app: app, window: placedWindow, interfaceOrientation: landscape), measured)
    _ = try? executeOnMainPrepared(command: nextCommand, activeApp: app)
    XCTAssertNotEqual(
      unscopedDigitizerBasis(app: app, window: placedWindow, interfaceOrientation: landscape),
      measured,
      "the next command must read the size again rather than reuse the kept one"
    )
    restoreDisplay()
    XCTAssertEqual(unscopedDigitizerBasis(app: app, window: placedWindow, interfaceOrientation: landscape), measured)
  }

  /// #5804: a smaller test-host display that cannot contain the landscape app window must not
  /// become the rotation basis. When the sole-screen route admits the app, it falls back to the
  /// window bounds so rotated taps remain inside the window.
  @MainActor
  func testSmallerReportedDisplayIsIgnoredForFullScreenLandscapeWindow() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    try XCTSkipUnless(
      soleScreenRouteIsOpen(for: app),
      "an app not proven full-screen must refuse instead of using window bounds; the placed-window test covers it"
    )
    let cached = mainOwned.soleDisplayPortraitSize
    let cachedConfirmation = mainOwned.confirmedSoleDisplaySize
    defer {
      mainOwned.soleDisplayPortraitSize = cached
      mainOwned.confirmedSoleDisplaySize = cachedConfirmation
    }
    mainOwned.soleDisplayPortraitSize = CGSize(width: 320, height: 568)

    let window = CGRect(x: 0, y: 0, width: 844, height: 390)
    let tap = SurfacePoint<InterfaceScreenSpace>(CGPoint(x: 652, y: 330))
    let expectations = [
      (RunnerInterfaceOrientation.landscapeRight, CGPoint(x: 60, y: 652)),
      (RunnerInterfaceOrientation.landscapeLeft, CGPoint(x: 330, y: 192)),
    ]
    for (orientation, expectedPoint) in expectations {
      let surface = SurfaceGeometry(
        windowOnScreen: SurfaceRect(window),
        panelNativeSize: nil,
        orientation: orientation
      )
      let geometry = try XCTUnwrap(digitizerGeometry(app: app, surface: surface))
      XCTAssertNil(geometry.panelNativeSize)
      XCTAssertEqual(geometry.digitizerBasis.rect, window)
      XCTAssertEqual(geometry.digitizerPoint(from: tap).point, expectedPoint)
    }
  }

  /// #5804: when the reported display cannot contain the window and the sole-screen route does not
  /// admit the app, the placed window must not become the rotation basis.
  @MainActor
  func testSmallerReportedDisplayRefusesPlacedWindow() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    try XCTSkipIf(
      soleScreenRouteIsOpen(for: app),
      "an app proven full-screen turns about its window; the full-screen test covers it"
    )
    let cached = mainOwned.soleDisplayPortraitSize
    let cachedConfirmation = mainOwned.confirmedSoleDisplaySize
    defer {
      mainOwned.soleDisplayPortraitSize = cached
      mainOwned.confirmedSoleDisplaySize = cachedConfirmation
    }
    mainOwned.soleDisplayPortraitSize = CGSize(width: 320, height: 568)

    let window = CGRect(x: 0, y: 0, width: 844, height: 390)
    for orientation in [RunnerInterfaceOrientation.landscapeRight, RunnerInterfaceOrientation.landscapeLeft] {
      let surface = SurfaceGeometry(
        windowOnScreen: SurfaceRect(window),
        panelNativeSize: nil,
        orientation: orientation
      )
      XCTAssertNil(digitizerGeometry(app: app, surface: surface))
    }
  }

  func testPanelContainsWindowChecksRotatedPanelAndTolerance() {
    let landscapeWindow = CGRect(x: 0, y: 0, width: 844, height: 390)
    let smallHost = CGSize(width: 320, height: 568)
    let fullDisplay = CGSize(width: 390, height: 844)
    let ipadDisplay = CGSize(width: 1024, height: 1366)
    for orientation in [RunnerInterfaceOrientation.landscapeRight, RunnerInterfaceOrientation.landscapeLeft] {
      XCTAssertFalse(Self.panelContainsWindow(portraitSize: smallHost, window: landscapeWindow, orientation: orientation))
      XCTAssertTrue(Self.panelContainsWindow(portraitSize: fullDisplay, window: landscapeWindow, orientation: orientation))
      XCTAssertTrue(
        Self.panelContainsWindow(
          portraitSize: fullDisplay,
          window: CGRect(x: 0, y: 0, width: 844.5, height: 390.5),
          orientation: orientation
        )
      )
      XCTAssertTrue(
        Self.panelContainsWindow(
          portraitSize: fullDisplay,
          window: CGRect(x: -0.5, y: -0.5, width: 844, height: 390),
          orientation: orientation
        )
      )
      XCTAssertFalse(
        Self.panelContainsWindow(
          portraitSize: fullDisplay,
          window: CGRect(x: -2, y: 0, width: 844, height: 390),
          orientation: orientation
        )
      )
      XCTAssertFalse(
        Self.panelContainsWindow(
          portraitSize: fullDisplay,
          window: CGRect(x: 0, y: -2, width: 844, height: 390),
          orientation: orientation
        )
      )
      XCTAssertFalse(
        Self.panelContainsWindow(
          portraitSize: fullDisplay,
          window: CGRect(x: 0, y: 0, width: 846, height: 390),
          orientation: orientation
        )
      )
      XCTAssertFalse(
        Self.panelContainsWindow(
          portraitSize: ipadDisplay,
          window: CGRect(x: 1100, y: 100, width: 400, height: 500),
          orientation: orientation
        )
      )
    }
    XCTAssertFalse(
      Self.panelContainsWindow(
        portraitSize: fullDisplay,
        window: .null,
        orientation: RunnerInterfaceOrientation.landscapeRight
      )
    )
    XCTAssertFalse(
      Self.panelContainsWindow(
        portraitSize: .zero,
        window: landscapeWindow,
        orientation: RunnerInterfaceOrientation.landscapeRight
      )
    )
  }

  func testPanelCoversWindowSizeDistinguishesUndersizedReportFromOffScreenWindow() {
    let ipadDisplay = CGSize(width: 1024, height: 1366)
    let smallHost = CGSize(width: 320, height: 568)
    let offScreenRight = CGRect(x: 1100, y: 100, width: 400, height: 500)
    let offScreenLeft = CGRect(x: -50, y: 100, width: 400, height: 500)
    let fullScreenLandscape = CGRect(x: 0, y: 0, width: 844, height: 390)
    for orientation in [RunnerInterfaceOrientation.landscapeRight, RunnerInterfaceOrientation.landscapeLeft] {
      XCTAssertTrue(Self.panelCoversWindowSize(portraitSize: ipadDisplay, window: offScreenRight, orientation: orientation))
      XCTAssertTrue(Self.panelCoversWindowSize(portraitSize: ipadDisplay, window: offScreenLeft, orientation: orientation))
      XCTAssertFalse(Self.panelCoversWindowSize(portraitSize: smallHost, window: fullScreenLandscape, orientation: orientation))
      XCTAssertFalse(Self.panelCoversWindowSize(portraitSize: smallHost, window: offScreenRight, orientation: orientation))
    }
    XCTAssertFalse(
      Self.panelCoversWindowSize(
        portraitSize: ipadDisplay,
        window: .null,
        orientation: RunnerInterfaceOrientation.landscapeRight
      )
    )
    XCTAssertFalse(
      Self.panelCoversWindowSize(
        portraitSize: ipadDisplay,
        window: CGRect(x: 0, y: 0, width: -10, height: 500),
        orientation: RunnerInterfaceOrientation.landscapeRight
      )
    )
    XCTAssertFalse(
      Self.panelCoversWindowSize(
        portraitSize: .zero,
        window: offScreenRight,
        orientation: RunnerInterfaceOrientation.landscapeRight
      )
    )
  }

  /// #5804: a partially off-screen placed iPad window whose dimensions fit the reported display
  /// keeps using that valid panel as its rotation basis instead of being refused.
  @MainActor
  func testPartiallyOffScreenPlacedWindowPreservesValidPanelGeometry() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    try XCTSkipIf(
      soleScreenRouteIsOpen(for: app),
      "an app proven full-screen uses containment before falling back to window bounds"
    )
    let cached = mainOwned.soleDisplayPortraitSize
    let cachedConfirmation = mainOwned.confirmedSoleDisplaySize
    defer {
      mainOwned.soleDisplayPortraitSize = cached
      mainOwned.confirmedSoleDisplaySize = cachedConfirmation
    }
    let ipadPortrait = CGSize(width: 1024, height: 1366)
    mainOwned.soleDisplayPortraitSize = ipadPortrait

    let window = CGRect(x: 1100, y: 100, width: 400, height: 500)
    let tap = SurfacePoint<InterfaceScreenSpace>(CGPoint(x: 1200, y: 300))
    let expectations = [
      (RunnerInterfaceOrientation.landscapeRight, CGPoint(x: 724, y: 1200)),
      (RunnerInterfaceOrientation.landscapeLeft, CGPoint(x: 300, y: 166)),
    ]
    for (orientation, expectedPoint) in expectations {
      let surface = SurfaceGeometry(
        windowOnScreen: SurfaceRect(window),
        panelNativeSize: nil,
        orientation: orientation
      )
      let geometry = try XCTUnwrap(digitizerGeometry(app: app, surface: surface))
      XCTAssertEqual(geometry.panelNativeSize, ipadPortrait)
      XCTAssertEqual(geometry.digitizerBasis.rect, CGRect(x: 0, y: 0, width: 1366, height: 1024))
      XCTAssertEqual(geometry.digitizerPoint(from: tap).point, expectedPoint)
    }
  }

  /// #5804: a partially off-screen auxiliary window on an admitted full-screen iPhone whose
  /// dimensions fit the reported display preserves that valid panel as its rotation basis without
  /// confirming the deferred route.
  @MainActor
  func testPartiallyOffScreenAuxiliaryWindowOnPhonePreservesValidPanelGeometry() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    try XCTSkipUnless(
      soleScreenRouteIsOpen(for: app),
      "non-admitted placed windows are covered by testPartiallyOffScreenPlacedWindowPreservesValidPanelGeometry"
    )
    let cached = mainOwned.soleDisplayPortraitSize
    let cachedConfirmation = mainOwned.confirmedSoleDisplaySize
    defer {
      mainOwned.soleDisplayPortraitSize = cached
      mainOwned.confirmedSoleDisplaySize = cachedConfirmation
    }
    let phonePortrait = CGSize(width: 390, height: 844)
    mainOwned.soleDisplayPortraitSize = phonePortrait
    mainOwned.confirmedSoleDisplaySize = nil

    let auxiliaryWindow = CGRect(x: 700, y: 50, width: 200, height: 300)
    let tap = SurfacePoint<InterfaceScreenSpace>(CGPoint(x: 750, y: 100))
    let surface = SurfaceGeometry(
      windowOnScreen: SurfaceRect(auxiliaryWindow),
      panelNativeSize: nil,
      orientation: RunnerInterfaceOrientation.landscapeLeft
    )
    let geometry = try XCTUnwrap(digitizerGeometry(app: app, surface: surface, fromResolvedWindow: true))
    XCTAssertEqual(geometry.panelNativeSize, phonePortrait)
    XCTAssertEqual(geometry.digitizerBasis.rect, CGRect(x: 0, y: 0, width: 844, height: 390))
    XCTAssertEqual(geometry.digitizerPoint(from: tap).point, CGPoint(x: 100, y: 94))
    XCTAssertNil(
      mainOwned.confirmedSoleDisplaySize,
      "a window that is not 4-edge contained must not confirm the deferred route"
    )
  }

#if targetEnvironment(simulator)
  /// #5804: a plain coordinate tap command in landscape must not take the deferred route while the
  /// reported display size is unconfirmed by a resolved window. When the screen reports 320x568 and
  /// the resolved window is 844x390, tap (652, 330) must rotate against the resolved window
  /// ((60, 652) in landscapeRight and (330, 192) in landscapeLeft), never (-10, 652) or (330, -84).
  @MainActor
  func testCoordinateTapCommandWithUndersizedDisplayAndLandscapeWindowDoesNotLandOffTarget() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    try XCTSkipUnless(
      soleScreenRouteIsOpen(for: app),
      "an app not proven full-screen refuses instead of using window bounds"
    )
    let cached = mainOwned.soleDisplayPortraitSize
    let cachedConfirmation = mainOwned.confirmedSoleDisplaySize
    defer {
      mainOwned.soleDisplayPortraitSize = cached
      mainOwned.confirmedSoleDisplaySize = cachedConfirmation
    }

    let restoreDisplay = try overrideSoleScreenValues([
      "bounds": NSValue(cgRect: CGRect(x: 0, y: 0, width: 320, height: 568)),
      "scale": NSNumber(value: 1),
    ])
    defer { restoreDisplay() }

    let querySelector = #selector(getter: XCUIElementQuery.allElementsBoundByIndex)
    let queryMethod = try XCTUnwrap(class_getInstanceMethod(XCUIElementQuery.self, querySelector))
    let originalQuery = method_getImplementation(queryMethod)
    let stubbedWindow = app.children(matching: .window).firstMatch
    let queryBlock: @convention(block) (AnyObject) -> NSArray = { _ in [stubbedWindow] }
    let queryImp = imp_implementationWithBlock(queryBlock)
    method_setImplementation(queryMethod, queryImp)
    defer {
      method_setImplementation(queryMethod, originalQuery)
      imp_removeBlock(queryImp)
    }

    let existsSelector = #selector(getter: XCUIElement.exists)
    let existsMethod = try XCTUnwrap(class_getInstanceMethod(XCUIElement.self, existsSelector))
    let originalExists = method_getImplementation(existsMethod)
    let existsBlock: @convention(block) (AnyObject) -> Bool = { _ in true }
    let existsImp = imp_implementationWithBlock(existsBlock)
    method_setImplementation(existsMethod, existsImp)
    defer {
      method_setImplementation(existsMethod, originalExists)
      imp_removeBlock(existsImp)
    }

    let frameSelector = #selector(getter: XCUIElement.frame)
    let frameMethod = try XCTUnwrap(class_getInstanceMethod(XCUIElement.self, frameSelector))
    let originalFrame = method_getImplementation(frameMethod)
    let frameBlock: @convention(block) (AnyObject) -> CGRect = { _ in CGRect(x: 0, y: 0, width: 844, height: 390) }
    let frameImp = imp_implementationWithBlock(frameBlock)
    method_setImplementation(frameMethod, frameImp)
    defer {
      method_setImplementation(frameMethod, originalFrame)
      imp_removeBlock(frameImp)
    }

    var stubbedOrientation = RunnerInterfaceOrientation.landscapeRight
    let orientationSelector = #selector(RunnerSynthesizedGesture.interfaceOrientation(forApplication:))
    let orientationMethod = try XCTUnwrap(class_getClassMethod(RunnerSynthesizedGesture.self, orientationSelector))
    let originalOrientation = method_getImplementation(orientationMethod)
    let orientationBlock: @convention(block) (AnyObject, AnyObject) -> Int = { _, _ in stubbedOrientation }
    let orientationImp = imp_implementationWithBlock(orientationBlock)
    method_setImplementation(orientationMethod, orientationImp)
    defer {
      method_setImplementation(orientationMethod, originalOrientation)
      imp_removeBlock(orientationImp)
    }

    let restoreTouch = try replaceSimulatorTouchPreparation { _, _, _, _, _ in RunnerRecordedHIDTouch() }
    defer {
      RunnerRecordedHIDTouch.taps.removeAll()
      restoreTouch()
    }

    mainOwned.app = app
    mainOwned.bundleId = "com.callstack.agentdevice.runner"
    clearSnapshotXCTestChannelPenalty(reason: "fresh-runner")

    let resolvedWindow = try XCTUnwrap(resolveRunnerWindowElement(app: app))
    XCTAssertEqual(resolvedWindow.frame, CGRect(x: 0, y: 0, width: 844, height: 390))

    let expectations = [
      (RunnerInterfaceOrientation.landscapeRight, CGPoint(x: 60, y: 652)),
      (RunnerInterfaceOrientation.landscapeLeft, CGPoint(x: 330, y: 192)),
    ]
    for (orientation, expectedPoint) in expectations {
      stubbedOrientation = orientation
      RunnerRecordedHIDTouch.taps.removeAll()
      mainOwned.soleDisplayPortraitSize = nil

      XCTAssertNil(
        deferredWindowTapContext(app: app),
        "landscape tap must not defer window resolution before a resolved window confirms the display size"
      )

      let tap = try runnerCommandFixture(
        #"{"appBundleId":"com.callstack.agentdevice.runner","command":"tap","commandId":"tap-undersized-\#(orientation)","x":652,"y":330,"synthesized":true,"coordinateTapTextInputEvidence":{"targetBundleId":"com.callstack.agentdevice.runner","point":{"x":652,"y":330},"textInputRects":[]}}"#
      )
      let response = try executeOnMainPrepared(command: tap, activeApp: app, activeAppBundleId: "com.callstack.agentdevice.runner")
      XCTAssertTrue(response.ok, String(describing: response.error))
      XCTAssertEqual(RunnerRecordedHIDTouch.taps.count, 1)
      XCTAssertEqual(RunnerRecordedHIDTouch.taps.first?.point, expectedPoint)
      XCTAssertNil(
        mainOwned.confirmedSoleDisplaySize,
        "an undersized reported display must not be confirmed by a larger resolved window"
      )
    }
  }

  /// #5804: a display size confirmed by a resolved window survives the per-command
  /// `soleDisplayPortraitSize` reset so subsequent rotated taps keep the zero-query deferred route,
  /// and is invalidated when the reported screen size or target binding changes.
  @MainActor
  func testConfirmedDisplaySizePersistsAcrossCommandResetAndInvalidatesOnChange() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    try XCTSkipUnless(
      soleScreenRouteIsOpen(for: app),
      "deferred taps only apply to sole-screen phones"
    )
    let cached = mainOwned.soleDisplayPortraitSize
    let cachedConfirmation = mainOwned.confirmedSoleDisplaySize
    let cachedBundleId = mainOwned.bundleId
    let cachedPid = mainOwned.processIdentifier
    let cachedHealth = mainOwned.accessibilityHealth
    defer {
      mainOwned.soleDisplayPortraitSize = cached
      mainOwned.confirmedSoleDisplaySize = cachedConfirmation
      mainOwned.bundleId = cachedBundleId
      mainOwned.processIdentifier = cachedPid
      mainOwned.accessibilityHealth = cachedHealth
      clearSnapshotXCTestChannelPenalty(reason: "unit_test_cleanup")
    }

    var reportedBounds = CGRect(x: 0, y: 0, width: 390, height: 844)
    let selector = #selector(NSObject.value(forKey:))
    let inherited = try XCTUnwrap(class_getInstanceMethod(XCUIScreen.self, selector))
    class_addMethod(XCUIScreen.self, selector, method_getImplementation(inherited), method_getTypeEncoding(inherited))
    let target = try XCTUnwrap(class_getInstanceMethod(XCUIScreen.self, selector))
    let original = method_getImplementation(target)
    typealias ReadValue = @convention(c) (AnyObject, Selector, NSString) -> AnyObject?
    let readValue = unsafeBitCast(original, to: ReadValue.self)
    let read: @convention(block) (AnyObject, NSString) -> AnyObject? = { screen, key in
      switch key as String {
      case "bounds": return NSValue(cgRect: reportedBounds)
      case "scale": return NSNumber(value: 1)
      default: return readValue(screen, selector, key)
      }
    }
    let readImp = imp_implementationWithBlock(read)
    method_setImplementation(target, readImp)
    defer {
      method_setImplementation(target, original)
      imp_removeBlock(readImp)
    }

    let orientationSelector = #selector(RunnerSynthesizedGesture.interfaceOrientation(forApplication:))
    let orientationMethod = try XCTUnwrap(class_getClassMethod(RunnerSynthesizedGesture.self, orientationSelector))
    let originalOrientation = method_getImplementation(orientationMethod)
    let orientationBlock: @convention(block) (AnyObject, AnyObject) -> Int = { _, _ in
      RunnerInterfaceOrientation.landscapeRight
    }
    let orientationImp = imp_implementationWithBlock(orientationBlock)
    method_setImplementation(orientationMethod, orientationImp)
    defer {
      method_setImplementation(orientationMethod, originalOrientation)
      imp_removeBlock(orientationImp)
    }

    mainOwned.bundleId = "com.example.confirmed"
    mainOwned.processIdentifier = 1234
    mainOwned.accessibilityHealth = .healthy
    clearSnapshotXCTestChannelPenalty(reason: "test-setup")
    mainOwned.soleDisplayPortraitSize = nil
    mainOwned.confirmedSoleDisplaySize = nil

    XCTAssertNil(deferredWindowTapContext(app: app), "unconfirmed rotated tap must resolve a window first")

    let matchingSurface = SurfaceGeometry(
      windowOnScreen: SurfaceRect(CGRect(x: 0, y: 0, width: 844, height: 390)),
      panelNativeSize: nil,
      orientation: RunnerInterfaceOrientation.landscapeRight
    )
    XCTAssertNotNil(digitizerGeometry(app: app, surface: matchingSurface, fromResolvedWindow: true))
    XCTAssertEqual(
      mainOwned.confirmedSoleDisplaySize,
      ConfirmedSoleDisplaySize(
        portraitSize: CGSize(width: 390, height: 844),
        bundleId: "com.example.confirmed",
        processIdentifier: 1234
      )
    )

    // Simulate executePrepared resetting the per-command size cache on the next command.
    mainOwned.soleDisplayPortraitSize = nil
    let nextContext = try XCTUnwrap(deferredWindowTapContext(app: app))
    guard case .deferred = nextContext.windowSource else {
      return XCTFail("expected confirmed display size to keep the next rotated tap deferred")
    }

    // Changing the reported display size invalidates confirmation.
    reportedBounds = CGRect(x: 0, y: 0, width: 320, height: 568)
    mainOwned.soleDisplayPortraitSize = nil
    XCTAssertNil(deferredWindowTapContext(app: app), "changed reported size must require window re-confirmation")

    // Restoring the size for a different target binding also invalidates confirmation.
    reportedBounds = CGRect(x: 0, y: 0, width: 390, height: 844)
    mainOwned.soleDisplayPortraitSize = nil
    mainOwned.bundleId = "com.example.other"
    XCTAssertNil(deferredWindowTapContext(app: app), "changed target bundleId must require window re-confirmation")
    mainOwned.bundleId = "com.example.confirmed"
    mainOwned.processIdentifier = 5678
    XCTAssertNil(deferredWindowTapContext(app: app), "changed processIdentifier must require window re-confirmation")
  }

  /// #5804: when the XCTest AX channel is already penalized or unavailable, rotated taps keep the
  /// AX-free deferred route instead of falling back to blocking window queries.
  @MainActor
  func testPenalizedOrUnavailableAXChannelKeepsRotatedTapOnDeferredRoute() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    try XCTSkipUnless(
      soleScreenRouteIsOpen(for: app),
      "deferred taps only apply to sole-screen phones"
    )
    let cached = mainOwned.soleDisplayPortraitSize
    let cachedConfirmation = mainOwned.confirmedSoleDisplaySize
    let cachedBundleId = mainOwned.bundleId
    let cachedHealth = mainOwned.accessibilityHealth
    defer {
      mainOwned.soleDisplayPortraitSize = cached
      mainOwned.confirmedSoleDisplaySize = cachedConfirmation
      mainOwned.bundleId = cachedBundleId
      mainOwned.accessibilityHealth = cachedHealth
      clearSnapshotXCTestChannelPenalty(reason: "unit_test_cleanup")
    }

    let orientationSelector = #selector(RunnerSynthesizedGesture.interfaceOrientation(forApplication:))
    let orientationMethod = try XCTUnwrap(class_getClassMethod(RunnerSynthesizedGesture.self, orientationSelector))
    let originalOrientation = method_getImplementation(orientationMethod)
    let orientationBlock: @convention(block) (AnyObject, AnyObject) -> Int = { _, _ in
      RunnerInterfaceOrientation.landscapeRight
    }
    let orientationImp = imp_implementationWithBlock(orientationBlock)
    method_setImplementation(orientationMethod, orientationImp)
    defer {
      method_setImplementation(orientationMethod, originalOrientation)
      imp_removeBlock(orientationImp)
    }

    mainOwned.bundleId = "com.example.penalized"
    mainOwned.soleDisplayPortraitSize = CGSize(width: 390, height: 844)
    mainOwned.confirmedSoleDisplaySize = nil
    clearSnapshotXCTestChannelPenalty(reason: "test-setup")

    mainOwned.accessibilityHealth = .healthy
    XCTAssertNil(deferredWindowTapContext(app: app), "healthy unconfirmed channel resolves a window")

    mainOwned.accessibilityHealth = .unavailable
    let unavailableContext = try XCTUnwrap(deferredWindowTapContext(app: app))
    guard case .deferred = unavailableContext.windowSource else {
      return XCTFail("unavailable AX channel must keep rotated taps deferred")
    }

    mainOwned.accessibilityHealth = .healthy
    penalizeSnapshotXCTestChannel(bundleId: "com.example.penalized", reason: "unit_test")
    let penalizedContext = try XCTUnwrap(deferredWindowTapContext(app: app))
    guard case .deferred = penalizedContext.windowSource else {
      return XCTFail("penalized AX channel must keep rotated taps deferred")
    }
  }

  /// #5804: when rotated-tap window validation hits an AX rejection on a bridge-only app whose
  /// `accessibilityHealth` is `.unknown` with no penalty, the failure is retained for that app
  /// binding so subsequent rotated taps take the AX-free deferred route without re-querying windows.
  @MainActor
  func testWindowValidationAXRejectionIsRetainedForAppBinding() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    try XCTSkipUnless(
      soleScreenRouteIsOpen(for: app),
      "deferred taps only apply to sole-screen phones"
    )
    let cached = mainOwned.soleDisplayPortraitSize
    let cachedConfirmation = mainOwned.confirmedSoleDisplaySize
    let cachedFailedBinding = mainOwned.windowValidationFailedBinding
    let cachedBundleId = mainOwned.bundleId
    let cachedPid = mainOwned.processIdentifier
    let cachedHealth = mainOwned.accessibilityHealth
    defer {
      mainOwned.soleDisplayPortraitSize = cached
      mainOwned.confirmedSoleDisplaySize = cachedConfirmation
      mainOwned.windowValidationFailedBinding = cachedFailedBinding
      mainOwned.bundleId = cachedBundleId
      mainOwned.processIdentifier = cachedPid
      mainOwned.accessibilityHealth = cachedHealth
      clearSnapshotXCTestChannelPenalty(reason: "unit_test_cleanup")
    }

    let orientationSelector = #selector(RunnerSynthesizedGesture.interfaceOrientation(forApplication:))
    let orientationMethod = try XCTUnwrap(class_getClassMethod(RunnerSynthesizedGesture.self, orientationSelector))
    let originalOrientation = method_getImplementation(orientationMethod)
    let orientationBlock: @convention(block) (AnyObject, AnyObject) -> Int = { _, _ in
      RunnerInterfaceOrientation.landscapeRight
    }
    let orientationImp = imp_implementationWithBlock(orientationBlock)
    method_setImplementation(orientationMethod, orientationImp)
    defer {
      method_setImplementation(orientationMethod, originalOrientation)
      imp_removeBlock(orientationImp)
    }

    var queryCount = 0
    let querySelector = #selector(getter: XCUIElementQuery.allElementsBoundByIndex)
    let queryMethod = try XCTUnwrap(class_getInstanceMethod(XCUIElementQuery.self, querySelector))
    let originalQuery = method_getImplementation(queryMethod)
    let queryBlock: @convention(block) (AnyObject) -> NSArray = { _ in
      queryCount += 1
      return []
    }
    let queryImp = imp_implementationWithBlock(queryBlock)
    method_setImplementation(queryMethod, queryImp)
    defer {
      method_setImplementation(queryMethod, originalQuery)
      imp_removeBlock(queryImp)
    }

    mainOwned.bundleId = "com.example.bridge-only"
    mainOwned.processIdentifier = 2468
    mainOwned.accessibilityHealth = .unknown
    mainOwned.soleDisplayPortraitSize = CGSize(width: 390, height: 844)
    mainOwned.confirmedSoleDisplaySize = nil
    mainOwned.windowValidationFailedBinding = nil
    clearSnapshotXCTestChannelPenalty(reason: "test-setup")

    // First tap: unconfirmed + unknown AX health -> must try window validation, which rejects.
    XCTAssertNil(deferredWindowTapContext(app: app))
    let firstContext = try XCTUnwrap(try synthesizedCoordinateContext(app: app))
    XCTAssertEqual(firstContext.accessibilityHealth, .unavailable)
    XCTAssertEqual(queryCount, 1)
    XCTAssertEqual(
      mainOwned.windowValidationFailedBinding,
      TargetAppBinding(bundleId: "com.example.bridge-only", processIdentifier: 2468)
    )

    // Second tap on the same binding: uses AX-free deferred route without querying windows again.
    let secondContext = try XCTUnwrap(deferredWindowTapContext(app: app))
    guard case .deferred = secondContext.windowSource else {
      return XCTFail("subsequent rotated tap must stay on the deferred route after AX validation rejection")
    }
    XCTAssertEqual(queryCount, 1)

    // Changing the app binding resets the bypass so the new binding validates again.
    mainOwned.processIdentifier = 9999
    XCTAssertNil(deferredWindowTapContext(app: app))
    mainOwned.processIdentifier = 2468
    mainOwned.bundleId = "com.example.other-app"
    XCTAssertNil(deferredWindowTapContext(app: app))
  }
#endif

#if targetEnvironment(simulator)
  /// #4091: a portrait turn leaves the point as it is, so an unreadable display box does not refuse
  /// it through a placed window. On a simulator the HID contact then needs that display size, so the
  /// tap answers the HID refusal and sends nothing.
  @MainActor
  func testPortraitTapOnAnUnmeasuredSoleDisplayAnswersTheSimulatorHIDRefusal() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    let placedWindow = CGRect(x: 224, y: 207, width: 386, height: 682)
    let (context, cleanup) = try launchWithUnreadableDisplay(landscape: false, windowFrame: placedWindow)
    defer { cleanup() }
    XCTAssertEqual(
      Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app)),
      RunnerInterfaceOrientation.portrait
    )

    assertUnmeasuredDisplayHIDRefusal { try synthesizedTapAt(app: app, x: 40, y: 40, context: context) }
  }

  /// #4091: with the window query rejected (a tree XCTest cannot serialize) and the display
  /// unreadable there is no box at all. A portrait turn leaves the point as it is, so an admitted sole
  /// screen admits the tap as given; on a simulator its HID contact then answers the refusal.
  @MainActor
  func testWindowlessPortraitTapOnAnUnmeasuredSoleDisplayAnswersTheSimulatorHIDRefusal() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    let (_, cleanup) = try launchWithUnreadableDisplay(landscape: false, windowQueryRejected: true)
    defer { cleanup() }
    try XCTSkipUnless(
      soleScreenRouteIsOpen(for: app),
      "the sole-screen rule must admit the app; the landscape test covers refusal"
    )
    XCTAssertEqual(
      Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app)),
      RunnerInterfaceOrientation.portrait
    )

    assertUnmeasuredDisplayHIDRefusal { try synthesizedTapAt(app: app, x: 40, y: 40) }
  }

  /// The HID refusal, not a rotation refusal, shows that the point resolved and only the contact
  /// failed for want of the display size.
  private func assertUnmeasuredDisplayHIDRefusal(
    _ tap: () throws -> RunnerInteractionOutcome?,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    XCTAssertThrowsError(try tap(), file: file, line: line) { error in
      XCTAssertEqual((error as? RunnerUnsupportedOperationRefusal)?.kind, .gestureNotSent, file: file, line: line)
      XCTAssertEqual(
        (error as? RunnerUnsupportedOperationRefusal)?.message,
        Self.simulatorHIDTapRefusal(reason: "the display size could not be read").message,
        file: file,
        line: line
      )
    }
  }
#endif

  /// #4091: a landscape turn needs the box, and with the window query rejected no window can stand in
  /// for an unreadable display, so the tap refuses before it dispatches instead of falling back to the
  /// runner's own `UIScreen`.
  @MainActor
  func testWindowlessLandscapeTapRefusesWhenTheSoleDisplayCannotBeMeasured() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    let (_, cleanup) = try launchWithUnreadableDisplay(landscape: true, windowQueryRejected: true)
    defer { cleanup() }

    let outcome = try synthesizedTapAt(app: app, x: 40, y: 40)
    guard case .unsupported(let message, _)? = outcome else {
      return XCTFail("expected a refusal before dispatch, got \(String(describing: outcome))")
    }
    XCTAssertEqual(message, "synthesized coordinate tap could not resolve an app window with a finite screen frame")
  }

  /// A synthesized drag whose app window cannot be named is refused before any synthesis, so it
  /// reports that nothing was sent, unlike a tap, whose refusal keeps UNSUPPORTED_OPERATION.
  @MainActor
  func testWindowlessLandscapeDragRefusesAsNotDispatched() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    let (_, cleanup) = try launchWithUnreadableDisplay(landscape: true, windowQueryRejected: true)
    defer { cleanup() }

    let outcome = try synthesizedDragAt(app: app, x: 40, y: 40, x2: 120, y2: 40, durationMs: 100, profile: .fastSwipe)
    guard case .notDispatched(let message, _) = outcome else {
      return XCTFail("expected a not-dispatched refusal before synthesis, got \(outcome)")
    }
    XCTAssertEqual(message, "synthesized coordinate drag could not resolve an app window with a finite screen frame")
  }

#if targetEnvironment(simulator)
  /// #4091: when the device's only screen will not report its size, an app the sole-screen rule
  /// proves full-screen (an iPhone by its idiom) has a window that is the display, so its tap still
  /// turns about that window. On a simulator its HID contact then answers the refusal.
  @MainActor
  func testTapTurnsAboutTheWindowOnAnUnmeasuredSoleDisplayAndAnswersTheSimulatorHIDRefusal() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    let (context, cleanup) = try launchWithUnreadableDisplay(landscape: true)
    defer { cleanup() }
    try XCTSkipUnless(
      soleScreenRouteIsOpen(for: app),
      "the app must provably fill the screen; the refusal test covers it"
    )

    let orientation = Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app))
    let windowFrame = try XCTUnwrap(context).geometry.windowOnScreen.rect
    XCTAssertEqual(
      unscopedDigitizerBasis(app: app, window: windowFrame, interfaceOrientation: orientation),
      windowFrame
    )
    assertUnmeasuredDisplayHIDRefusal { try synthesizedTapAt(app: app, x: 40, y: 40, context: context) }
  }
#endif

  /// #4091: when the device's only screen will not report its size and the app is not proven to fill
  /// it, a placed window's smaller box is no basis to turn about (#3899), so a tap through a resolved
  /// window refuses before it dispatches instead of landing off target.
  @MainActor
  func testTapRefusesBeforeDispatchWhenTheSoleDisplayCannotBeMeasured() throws {
    try XCTSkipUnless(XCUIScreen.screens.count == 1, "a multi-screen host keeps its panel's window box")
    let placedWindow = CGRect(x: 224, y: 207, width: 386, height: 682)
    let (context, cleanup) = try launchWithUnreadableDisplay(landscape: true, windowFrame: placedWindow)
    defer { cleanup() }
    try XCTSkipIf(
      soleScreenRouteIsOpen(for: app),
      "an app proven full-screen turns about its window; the full-screen test covers it"
    )

    XCTAssertNil(
      unscopedDigitizerBasis(app: app, window: placedWindow, interfaceOrientation: RunnerInterfaceOrientation.landscapeRight)
    )
    XCTAssertEqual(
      unscopedDigitizerBasis(app: app, window: placedWindow, interfaceOrientation: RunnerInterfaceOrientation.portrait),
      placedWindow,
      "portrait skips the box read (only landscape and upside-down read it), so it must not refuse"
    )
    let outcome = try synthesizedTapAt(app: app, x: 40, y: 40, context: context)
    guard case .unsupported(let message, _)? = outcome else {
      return XCTFail("expected a refusal before dispatch, got \(String(describing: outcome))")
    }
    guard case .unsupported(let refusal, _) = Self.unmeasuredSoleDisplayOutcome(gesture: "tap") else {
      return XCTFail("the unmeasured-display outcome must be a refusal")
    }
    XCTAssertEqual(message, refusal)
  }

#if targetEnvironment(simulator)
  /// #5574: an attached display makes the sole-screen read answer nothing, while the app's window
  /// still names the display that hosts it. The contact must normalize against that routed display,
  /// because a blind sole-screen or main fallback has no box to scale by, and a wrong one lands the
  /// tap somewhere else. The stub is the resolver: it answers the routed screen the real read would
  /// answer for a phone window, 1320x2868 px at scale 3.
  @MainActor
  func testSimulatorHIDTapNormalizesAgainstTheRoutedDisplayWhenTheSoleScreenIsUnreadable() throws {
    // 1320x2868 px at scale 3 is the box a phone window reports.
    let tap = try tapOnUnreadableSoleScreen(routedScreen: SizedScreenFixture(widthPx: 1320, heightPx: 2868, scale: 3))
    XCTAssertEqual(tap?.screenSize, CGSize(width: 440, height: 956))
    XCTAssertEqual(tap?.point, CGPoint(x: 40, y: 40), "a portrait turn dispatches the point as given")
  }

  /// #5574: with neither the routed display nor the sole screen measurable, the tap refuses and sends
  /// nothing. It never invents a box, because a contact normalized against a guess would land on an
  /// unknown point of whatever display the HID sender belongs to.
  @MainActor
  func testSimulatorHIDTapSendsNothingWhenNeitherTheRoutedDisplayNorTheSoleScreenIsMeasurable() throws {
    // The same screen, refusing to measure itself.
    XCTAssertNil(try tapOnUnreadableSoleScreen(routedScreen: SizedScreenFixture(widthPx: 1320, heightPx: 2868, scale: 0)))
  }

  /// A turned app's tap keeps the old rule: the routed box answers a portrait turn only, because a
  /// turned point rotates against a panel basis first, which an unreadable sole screen cannot give.
  @MainActor
  func testLandscapeTapOnAnUnreadableSoleScreenStillRefusesARoutedDisplay() throws {
    XCTAssertNil(
      try tapOnUnreadableSoleScreen(
        routedScreen: SizedScreenFixture(widthPx: 1320, heightPx: 2868, scale: 3),
        landscape: true
      )
    )
  }

  /// Launches the app whose window routes a tap, hides the sole screen's box, and answers the routed
  /// screen with `routedScreen`. Dispatches one coordinate tap and returns the contact it recorded,
  /// or nil when the tap refused and sent nothing. The stub stands in for the resolver's screen
  /// answer; the bridge fixtures prove the real resolver reads that screen off this same window, so
  /// the stub checks the window the resolver was handed, never a fresh screen of its own.
  @MainActor
  private func tapOnUnreadableSoleScreen(
    routedScreen: SizedScreenFixture,
    landscape: Bool = false
  ) throws -> (point: CGPoint, screenSize: CGSize)? {
    let (windowContext, cleanup) = try launchWithUnreadableDisplay(landscape: landscape)
    defer { cleanup() }
    let context = try XCTUnwrap(windowContext)
    let routedWindow = try XCTUnwrap(context.dispatchWindow)
    RunnerRecordedHIDTouch.taps = []
    let restorePrepare = try replaceSimulatorTouchPreparation { _, resolvedWindow, screen, _, _ in
      XCTAssertTrue(
        resolvedWindow === routedWindow,
        "the contact must prepare on the display the resolved window routes to, not the sole screen"
      )
      screen?.pointee = routedScreen
      return RunnerRecordedHIDTouch()
    }
    defer { restorePrepare() }
    do {
      let outcome = try synthesizedTapAt(app: app, x: 40, y: 40, context: context)
      guard case .performed? = outcome else {
        XCTFail("the contact answered neither performed nor refused: \(String(describing: outcome))")
        return nil
      }
      XCTAssertEqual(RunnerRecordedHIDTouch.taps.count, 1)
      return try XCTUnwrap(RunnerRecordedHIDTouch.taps.first)
    } catch {
      XCTAssertTrue(RunnerRecordedHIDTouch.taps.isEmpty, "an unmeasurable display dispatches no contact")
      XCTAssertEqual(
        (error as? RunnerUnsupportedOperationRefusal)?.kind,
        .gestureNotSent,
        "a refusal sends the tap as not-dispatched"
      )
      return nil
    }
  }
#endif
#endif

  func testSoleScreenReferenceFrameRefusesAnUnknownOrientationOrAnEmptyScreen() {
    XCTAssertNil(
      Self.soleScreenReferenceFrame(
        portraitSize: CGSize(width: 402, height: 874),
        interfaceOrientation: RunnerInterfaceOrientation.unknown
      )
    )
    XCTAssertNil(
      Self.soleScreenReferenceFrame(
        portraitSize: .zero,
        interfaceOrientation: RunnerInterfaceOrientation.portrait
      )
    )
  }

  func testPlannedMultiTouchGestureAcceptsMatchingInBoundsTrajectories() throws {
    let plan = try JSONDecoder().decode(
      RunnerGesturePlan.self,
      from: Data(
        #"{"topology":"multi","intent":"pan","durationMs":32,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":80,"y":80}},{"offsetMs":16,"point":{"x":90,"y":85}},{"offsetMs":32,"point":{"x":100,"y":90}}]},{"pointerId":1,"samples":[{"offsetMs":0,"point":{"x":80,"y":120}},{"offsetMs":16,"point":{"x":90,"y":125}},{"offsetMs":32,"point":{"x":100,"y":130}}]}]}"#.utf8
      )
    )

    XCTAssertNil(plannedGestureValidationError(plan))
    XCTAssertEqual(plannedGestureExecution(for: plan), .sampled(schedule: nil))
  }

  func testPlannedMultiTouchGestureRejectsMismatchedOffsets() throws {
    let plan = try JSONDecoder().decode(
      RunnerGesturePlan.self,
      from: Data(
        #"{"topology":"multi","intent":"transform","durationMs":32,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":80,"y":80}},{"offsetMs":32,"point":{"x":100,"y":90}}]},{"pointerId":1,"samples":[{"offsetMs":0,"point":{"x":80,"y":120}},{"offsetMs":31,"point":{"x":100,"y":130}}]}]}"#.utf8
      )
    )

    XCTAssertEqual(
      plannedGestureValidationError(plan),
      "planned pointer sample offsets must match and strictly increase"
    )
  }

  func testPlannedTapAcceptsTwoToFiveStationaryContacts() throws {
    for count in [2, 5] {
      let plan = try decodedMultiContactPlan(intent: "tap", starts: tapStarts(count))
      XCTAssertNil(plannedGestureValidationError(plan), "\(count) contacts")
      XCTAssertEqual(plannedGestureExecution(for: plan), .sampled(schedule: nil))
    }
  }

  func testPlannedTapRejectsOneOrSixContacts() throws {
    for count in [1, 6] {
      let plan = try decodedMultiContactPlan(intent: "tap", starts: tapStarts(count))
      XCTAssertEqual(
        plannedGestureValidationError(plan),
        "planned gesture pointer count does not match topology",
        "\(count) contacts"
      )
    }
  }

  func testPlannedTapRejectsMovingAndCoincidentContacts() throws {
    let moving = try decodedMultiContactPlan(
      intent: "tap", starts: tapStarts(3), lastPointerEndsAt: (x: 150, y: 150)
    )
    XCTAssertEqual(plannedGestureValidationError(moving), "planned tap contacts must not move")

    let coincident = try decodedMultiContactPlan(
      intent: "tap", starts: [(x: 40, y: 40), (x: 80, y: 40), (x: 40, y: 40)]
    )
    XCTAssertEqual(
      plannedGestureValidationError(coincident),
      "planned tap contacts must start on distinct points"
    )
  }

  func testPlannedPinchStillRequiresExactlyTwoContacts() throws {
    let plan = try decodedMultiContactPlan(intent: "pinch", starts: tapStarts(3))
    XCTAssertEqual(
      plannedGestureValidationError(plan),
      "planned gesture pointer count does not match topology"
    )
  }

  private func tapStarts(_ count: Int) -> [(x: Double, y: Double)] {
    (0..<count).map { index in (x: 20 + Double(index) * 30, y: 100) }
  }

  /// Stationary contacts held for 50 ms; `lastPointerEndsAt` moves the last contact's final sample.
  private func decodedMultiContactPlan(
    intent: String,
    starts: [(x: Double, y: Double)],
    lastPointerEndsAt: (x: Double, y: Double)? = nil
  ) throws -> RunnerGesturePlan {
    let pointers = starts.enumerated().map { index, start -> String in
      let end = index == starts.count - 1 ? lastPointerEndsAt ?? start : start
      return #"{"pointerId":\#(index),"samples":[{"offsetMs":0,"point":{"x":\#(start.x),"y":\#(start.y)}},{"offsetMs":50,"point":{"x":\#(end.x),"y":\#(end.y)}}]}"#
    }
    let json = #"{"topology":"multi","intent":"\#(intent)","durationMs":50,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[\#(pointers.joined(separator: ","))]}"#
    return try JSONDecoder().decode(RunnerGesturePlan.self, from: Data(json.utf8))
  }

  func testSinglePointerFlingUsesFastSwipeExecution() throws {
    let plan = try JSONDecoder().decode(
      RunnerGesturePlan.self,
      from: Data(
        #"{"topology":"single","intent":"fling","executionProfile":"endpoint-hold","durationMs":100,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":160,"y":150}},{"offsetMs":100,"point":{"x":40,"y":150}}]}]}"#.utf8
      )
    )

    XCTAssertEqual(plannedGestureExecution(for: plan), .fastSwipe)
  }

  func testSinglePointerTimedPanUsesSampledExecution() throws {
    let plan = try JSONDecoder().decode(
      RunnerGesturePlan.self,
      from: Data(
        #"{"topology":"single","intent":"pan","executionProfile":"timed-pan","durationMs":500,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":160,"y":150}},{"offsetMs":250,"point":{"x":100,"y":150}},{"offsetMs":500,"point":{"x":40,"y":150}}]}]}"#.utf8
      )
    )

    XCTAssertEqual(plannedGestureExecution(for: plan), .sampled(schedule: "timed-pan"))
  }

  func testSinglePointerEndpointHoldUsesFastSwipeExecution() throws {
    let plan = try JSONDecoder().decode(
      RunnerGesturePlan.self,
      from: Data(
        #"{"topology":"single","intent":"pan","executionProfile":"endpoint-hold","durationMs":500,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":160,"y":150}},{"offsetMs":500,"point":{"x":40,"y":150}}]}]}"#.utf8
      )
    )

    XCTAssertNil(plannedGestureValidationError(plan))
    XCTAssertEqual(plannedGestureExecution(for: plan), .fastSwipe)
  }

  func testSinglePointerGestureRejectsMissingExecutionProfile() throws {
    let plan = try JSONDecoder().decode(
      RunnerGesturePlan.self,
      from: Data(
        #"{"topology":"single","intent":"pan","durationMs":500,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":160,"y":150}},{"offsetMs":500,"point":{"x":40,"y":150}}]}]}"#.utf8
      )
    )

    XCTAssertEqual(
      plannedGestureValidationError(plan),
      "single-pointer gesture requires a supported execution profile"
    )
  }

  func testScreenEdgeFlingUsesTheEdgeTouchOnlyOnASimulator() throws {
    let edge = try decodedFlingPlan(contactOrigin: #""screen-edge""#)
    let inPage = try decodedFlingPlan(contactOrigin: nil)

    XCTAssertNil(plannedGestureValidationError(edge))
#if os(iOS) && targetEnvironment(simulator)
    XCTAssertEqual(plannedGestureExecution(for: edge), .screenEdgeTouch)
    XCTAssertEqual(plannedGestureExecution(for: edge).schedule, "edge-ease-in")
#else
    XCTAssertEqual(plannedGestureExecution(for: edge), .fastSwipe)
#endif
    XCTAssertEqual(plannedGestureExecution(for: inPage), .fastSwipe)
    XCTAssertEqual(plannedGestureExecution(for: inPage).schedule, "endpoint-hold")
  }

  func testOnlyASuccessfulPlannedGestureReportsItsSchedule() {
    let performed = Response(ok: true, data: DataPayload(message: "fling"))
    let refused = Response(ok: false, error: ErrorPayload(code: "UNSUPPORTED_OPERATION", message: "refused"))

    XCTAssertEqual(Self.reportingSchedule("edge-ease-in", in: performed).data?.executionProfile, "edge-ease-in")
    XCTAssertNil(Self.reportingSchedule(nil, in: performed).data?.executionProfile)
    XCTAssertNil(Self.reportingSchedule("edge-ease-in", in: refused).data)
  }

  func testPlannedGestureRejectsAnUnknownContactOrigin() throws {
    let plan = try decodedFlingPlan(contactOrigin: #""screen-corner""#)

    XCTAssertEqual(plannedGestureValidationError(plan), "planned gesture has an unsupported contact origin")
  }

  func testMultiTouchGestureCannotStartAsAScreenEdgeTouch() throws {
    let plan = try JSONDecoder().decode(
      RunnerGesturePlan.self,
      from: Data(
        #"{"topology":"multi","intent":"pan","contactOrigin":"screen-edge","durationMs":32,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":80,"y":80}},{"offsetMs":32,"point":{"x":100,"y":90}}]},{"pointerId":1,"samples":[{"offsetMs":0,"point":{"x":80,"y":120}},{"offsetMs":32,"point":{"x":100,"y":130}}]}]}"#.utf8
      )
    )

    XCTAssertEqual(
      plannedGestureValidationError(plan),
      "only a single-pointer gesture can start as a screen-edge touch"
    )
  }

  /// A right-edge fling; `contactOrigin` is the raw JSON value, or nil to omit the field.
  private func decodedFlingPlan(contactOrigin: String?) throws -> RunnerGesturePlan {
    let origin = contactOrigin.map { #""contactOrigin":\#($0),"# } ?? ""
    let json = #"{"topology":"single","intent":"fling","executionProfile":"endpoint-hold",\#(origin)"durationMs":100,"viewport":{"x":0,"y":0,"width":200,"height":300},"pointers":[{"pointerId":0,"samples":[{"offsetMs":0,"point":{"x":8,"y":150}},{"offsetMs":100,"point":{"x":170,"y":150}}]}]}"#
    return try JSONDecoder().decode(RunnerGesturePlan.self, from: Data(json.utf8))
  }

}
#endif
