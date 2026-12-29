import AgentDeviceSnapshotPresentation
import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
  func testKeyboardProbeIsAllowedAtEveryAccessibilityHealthExceptUnavailable() {
    let cases: [(health: RunnerAccessibilityHealth, allowsProbe: Bool)] = [
      (.unknown, true),
      (.healthy, true),
      (.unavailable, false),
    ]
    for testCase in cases {
      let context = synthesizedGestureTestContext(accessibilityHealth: testCase.health)
      XCTAssertEqual(context.allowsKeyboardProbe, testCase.allowsProbe, "axHealth=\(testCase.health.rawValue)")
    }
  }

  func testCoordinateTapTextInputProbeSkipsPenalizedXCTestChannel() {
    XCTAssertTrue(shouldProbeCoordinateTapTextInput(xCTestChannelPenalized: false, evidence: nil, point: nil, targetBundleId: nil))
    XCTAssertFalse(shouldProbeCoordinateTapTextInput(xCTestChannelPenalized: true, evidence: nil, point: nil, targetBundleId: nil))
  }

  func testCoordinateTapTextInputProbeSkipsSpringboardTargetWithoutMatchingTextInputEvidence() {
    let point = CGPoint(x: 188, y: 752)
    XCTAssertFalse(
      shouldProbeCoordinateTapTextInput(
        xCTestChannelPenalized: false,
        evidence: nil,
        point: point,
        targetBundleId: RunnerTests.springboardBundleId
      ),
      "raw coordinate taps routed to SpringBoard without evidence must not crawl SpringBoard's AX tree"
    )
    let appEvidence = CoordinateTapTextInputEvidence(
      targetBundleId: "com.example.app",
      point: RunnerGesturePoint(x: 188, y: 752),
      textInputRects: []
    )
    XCTAssertFalse(
      shouldProbeCoordinateTapTextInput(
        xCTestChannelPenalized: false,
        evidence: appEvidence,
        point: point,
        targetBundleId: RunnerTests.springboardBundleId
      ),
      "mismatched app evidence over SpringBoard must still skip probing SpringBoard"
    )
    let springboardSearchEvidence = CoordinateTapTextInputEvidence(
      targetBundleId: RunnerTests.springboardBundleId,
      point: RunnerGesturePoint(x: 188, y: 120),
      textInputRects: [RunnerGestureViewport(x: 20, y: 96, width: 335, height: 44)]
    )
    XCTAssertTrue(
      shouldProbeCoordinateTapTextInput(
        xCTestChannelPenalized: false,
        evidence: springboardSearchEvidence,
        point: CGPoint(x: 188, y: 120),
        targetBundleId: RunnerTests.springboardBundleId
      ),
      "matching SpringBoard evidence with a text field at the tap point must still probe for bare typing"
    )
    let springboardNonInputEvidence = CoordinateTapTextInputEvidence(
      targetBundleId: RunnerTests.springboardBundleId,
      point: RunnerGesturePoint(x: 188, y: 752),
      textInputRects: [RunnerGestureViewport(x: 20, y: 96, width: 335, height: 44)]
    )
    XCTAssertFalse(
      shouldProbeCoordinateTapTextInput(
        xCTestChannelPenalized: false,
        evidence: springboardNonInputEvidence,
        point: point,
        targetBundleId: RunnerTests.springboardBundleId
      ),
      "matching SpringBoard evidence with no text field at the tap point must skip probing"
    )
    XCTAssertTrue(
      shouldProbeCoordinateTapTextInput(
        xCTestChannelPenalized: false,
        evidence: nil,
        point: point,
        targetBundleId: "com.example.app"
      ),
      "non-SpringBoard targets without evidence keep probing"
    )
  }

  func testOnlySynthesizedSequenceTapStepsAreSynthesizedTaps() {
    XCTAssertEqual(synthesizedKind(forSequenceStep: sequenceStep("tap", synthesized: true)), .tap)
    XCTAssertNil(synthesizedKind(forSequenceStep: sequenceStep("tap", synthesized: nil)))
    XCTAssertNil(synthesizedKind(forSequenceStep: sequenceStep("doubleTap", synthesized: true)))
  }

  func testSequenceLongPressStepsAreSynthesizedWithoutARequestFlag() {
    for synthesized in [nil, true] as [Bool?] {
#if os(iOS)
      XCTAssertEqual(synthesizedKind(forSequenceStep: sequenceStep("longPress", synthesized: synthesized)), .longPress)
#else
      XCTAssertNil(synthesizedKind(forSequenceStep: sequenceStep("longPress", synthesized: synthesized)))
#endif
    }
  }

  /// Every failed synthesis is the call's refusal: a deadline that expired before dispatch, a
  /// producer refusal, and a thrown not-sent refusal. No XCTest coordinate gesture replaces any of them.
  @MainActor
  func testFailedSynthesisIsTheCallsRefusal() throws {
    let refusals: [(name: String, synthesize: () throws -> RunnerInteractionOutcome?, expected: RunnerInteractionOutcome)] = [
      ("deadline", { nil }, .unsupported(message: "synthesized gesture deadline expired before dispatch", hint: nil)),
      ("unsupported", { .unsupported(message: "forced", hint: "forced hint") }, .unsupported(message: "forced", hint: "forced hint")),
      ("notDispatched", { .notDispatched(message: "forced", hint: "forced hint") }, .notDispatched(message: "forced", hint: "forced hint")),
      ("notSent", { throw RunnerUnsupportedOperationRefusal(kind: .gestureNotSent, message: "forced", hint: "forced hint") }, .unsupported(message: "forced", hint: "forced hint")),
    ]
    for refusal in refusals {
      guard case .refused(_, let outcome) = try performSynthesizedGesture(refusal.synthesize) else {
        XCTFail("refused: \(refusal.name)")
        continue
      }
      XCTAssertEqual(String(describing: outcome), String(describing: refusal.expected), refusal.name)
    }
    guard case .performed = try performSynthesizedGesture({ .performed }) else {
      return XCTFail("a performed synthesis is performed")
    }
  }

  private func synthesizedGestureTestContext(
    accessibilityHealth: RunnerAccessibilityHealth
  ) -> SynthesizedCoordinateContext {
    SynthesizedCoordinateContext(
      geometry: SurfaceGeometry(windowOnScreen: SurfaceRect(CGRect(x: 0, y: 0, width: 390, height: 844)), panelNativeSize: nil, orientation: 1),
      windowSource: .resolved(app.windows.firstMatch, fillsSoleScreen: false),
      accessibilityHealth: accessibilityHealth
    )
  }

  private func sequenceStep(_ kind: String, synthesized: Bool?) -> SequenceStep {
    SequenceStep(kind: kind, x: 10, y: 20, durationMs: nil, pauseMs: nil, synthesized: synthesized)
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
private struct CoordinateTapTextInputFixture: Decodable {
  let name: String
  let point: RunnerGesturePoint
  let dispatchPoint: RunnerGesturePoint?
  let activeBundleId: String
  let expectedEvidence: CoordinateTapTextInputEvidence?
  let probe: Bool
}

extension RunnerTests {
  func testCoordinateTapTextInputAdmissionMatchesGoldenTable() throws {
    var root = URL(fileURLWithPath: #filePath)
    for _ in 0..<6 { root.deleteLastPathComponent() }
    let fixtures = try JSONDecoder().decode([CoordinateTapTextInputFixture].self, from:
      Data(contentsOf: root.appendingPathComponent("contracts/fixtures/coordinate-tap-text-input.json")))
    XCTAssertFalse(fixtures.isEmpty)
    for fixture in fixtures {
      let point = fixture.dispatchPoint ?? fixture.point
      XCTAssertEqual(shouldProbeCoordinateTapTextInput(
        xCTestChannelPenalized: false,
        evidence: fixture.expectedEvidence,
        point: CGPoint(x: point.x, y: point.y),
        targetBundleId: fixture.activeBundleId
      ), fixture.probe, fixture.name)
    }
    XCTAssertTrue(shouldProbeCoordinateTapTextInput(xCTestChannelPenalized: false, evidence: nil, point: nil, targetBundleId: nil), "raw coordinates keep probing")
  }
}
#endif
