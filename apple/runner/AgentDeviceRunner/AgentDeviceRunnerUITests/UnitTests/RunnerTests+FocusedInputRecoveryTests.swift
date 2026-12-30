#if AGENT_DEVICE_RUNNER_UNIT_TESTS
import AgentDeviceSnapshotPresentation
import XCTest

extension RunnerTests {
  func testHiddenInputProbePointsStayInsideTheContainerAndSeparateInputsInOneRow() {
    let container = CGRect(x: 20, y: 242, width: 352, height: 54)
    let points = Self.hiddenInputProbePoints(in: container)
    XCTAssertEqual(points.count, 24)
    XCTAssertTrue(points.allSatisfy(container.contains))
    for input in [CGRect(x: 30, y: 252, width: 88, height: 34), CGRect(x: 132, y: 252, width: 88, height: 34)] {
      XCTAssertTrue(points.prefix(8).contains(where: input.contains), "the first row reaches \(input)")
    }
    XCTAssertEqual(Self.hiddenInputProbePoints(in: .zero), [])
  }

  @MainActor
  func testBothTreeWalksAddTheHiddenInputUnderItsContainerOnly() throws {
    let frame = CGRect(x: 20, y: 120, width: 300, height: 54)
    let input = ElementAttributesFixture(.textField, frame.insetBy(dx: 10, dy: 10), identifier: "input")
    let container = ElementAttributesFixture(.other, frame, label: "Card", identifier: "container")
    let sibling = ElementAttributesFixture(.button, frame.offsetBy(dx: 0, dy: 70), label: "Next", identifier: "sibling")
    let window = ElementAttributesFixture(
      .window, CGRect(x: 0, y: 0, width: 390, height: 844), identifier: "window", children: [container, sibling])
    let root = ElementAttributesFixture(.application, window.frame, identifier: "app", children: [window])
    for hidden in [nil, HiddenFocusedInput(container: container, input: input)] {
      let context = SnapshotTraversalContext(
        queryRoot: app, rootSnapshot: root, rootReadDuration: 0,
        viewport: .missing(reason: .notProvided), keyboardBand: nil, hiddenFocusedInput: hidden
      )
      for projection in [CaptureHint.Projection.raw, .regular] {
        let hint = CaptureHint(
          projection: projection, depth: nil, regularPresentedDepth: nil, interactiveOnly: false, customActions: false
        )
        let nodes = projection == .raw
          ? try rawTreeSnapshotAcquisition(context: context, hint: hint).nodes
          : try recursiveTreeSnapshotAcquisition(
              context: context, policy: .fullBounds, hint: hint, processingDeadline: .distantFuture
            ).acquisition.nodes
        let expected = hidden == nil ? ["app", "window", "container", "sibling"] : ["app", "window", "container", "input", "sibling"]
        XCTAssertEqual(nodes.map(\.identifier), expected, projection.rawValue)
        XCTAssertEqual(nodes.map(\.index), Array(nodes.indices), projection.rawValue)
        guard hidden != nil else { continue }
        XCTAssertEqual(nodes[3].parentIndex, 2, projection.rawValue)
        XCTAssertEqual(nodes[3].depth, nodes[2].depth + 1, projection.rawValue)
        XCTAssertEqual(nodes[4].parentIndex, 1, projection.rawValue)
      }
    }
  }

  #if os(iOS)
  @MainActor
  func testHiddenFocusedInputRecoveryAcceptsAnOffscreenKeyboardFact() throws {
    app.launchArguments = ["--agent-device-hidden-inputs"]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let container = app.otherElements["hidden-inputs-container"]
    XCTAssertTrue(container.waitForFixtureExistence(timeout: appExistenceTimeout))
    container.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 55, dy: 27)).tap()
    try XCTSkipUnless(
      app.keyboards.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout),
      "software keyboard is down: this simulator cannot exercise the recovery"
    )
    let hint = CaptureHint(
      projection: .raw, depth: nil, regularPresentedDepth: nil, interactiveOnly: false, customActions: false
    )
    let context = try XCTUnwrap(makeSnapshotTraversalContext(app: app, hint: hint))
    // Hold the same captured tree and vary the keyboard fact to exercise the recovery gate.
    let hidden = try XCTUnwrap(captureHiddenFocusedInput(
      app: app, rootSnapshot: context.rootSnapshot, viewport: context.viewport,
      keyboardBand: .offscreen, deadline: .distantFuture
    ))
    XCTAssertEqual(hidden.input.identifier, "hidden-first")
    XCTAssertEqual(hidden.container.identifier, "hidden-inputs-container")
    XCTAssertNil(captureHiddenFocusedInput(
      app: app, rootSnapshot: context.rootSnapshot, viewport: context.viewport,
      keyboardBand: .absent, deadline: .distantFuture
    ))
  }

  @MainActor
  func testOnlyAFocusedInputHiddenByItsContainerIsRecovered() throws {
    app.launchArguments = ["--agent-device-hidden-inputs"]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let container = app.otherElements["hidden-inputs-container"]
    XCTAssertTrue(container.waitForFixtureExistence(timeout: appExistenceTimeout))
    let hint = CaptureHint(
      projection: .raw, depth: nil, regularPresentedDepth: nil, interactiveOnly: false, customActions: false
    )
    let unfocused = try XCTUnwrap(makeSnapshotTraversalContext(app: app, hint: hint))
    XCTAssertNil(unfocused.hiddenFocusedInput)

    let origin = container.coordinate(withNormalizedOffset: .zero)
    for (identifier, type, x) in [("hidden-first", "TextField", 55.0), ("hidden-second", "SecureTextField", 155.0)] {
      origin.withOffset(CGVector(dx: x, dy: 27)).tap()
      try XCTSkipUnless(
        app.keyboards.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout),
        "software keyboard is down: this simulator cannot exercise the recovery"
      )
      let context = try XCTUnwrap(makeSnapshotTraversalContext(app: app, hint: hint))
      let nodes = try rawTreeSnapshotAcquisition(context: context, hint: hint).nodes
      let focused = nodes.filter { $0.focused == true }
      XCTAssertEqual(focused.map(\.identifier), [identifier])
      XCTAssertEqual(focused.first?.type, type)
      XCTAssertEqual(focused.first?.rect, SnapshotRect(x: 20 + x - 45, y: 130, width: 90, height: 34))
      XCTAssertEqual(
        focused.first?.parentIndex, nodes.first { $0.identifier == "hidden-inputs-container" }?.index)
      XCTAssertEqual(nodes.filter { $0.identifier?.hasPrefix("hidden-") == true }.count, 2, "container and one input")
    }

    let visible = app.textFields["visible-input"]
    visible.tap()
    XCTAssertTrue(keyboardFocusConfirmed(app: app, element: visible))
    let ordinary = try XCTUnwrap(makeSnapshotTraversalContext(app: app, hint: hint))
    XCTAssertNil(ordinary.hiddenFocusedInput)
    let nodes = try rawTreeSnapshotAcquisition(context: ordinary, hint: hint).nodes
    XCTAssertEqual(nodes.filter { $0.focused == true }.map(\.identifier), ["visible-input"])
  }
  #endif
}
#endif
