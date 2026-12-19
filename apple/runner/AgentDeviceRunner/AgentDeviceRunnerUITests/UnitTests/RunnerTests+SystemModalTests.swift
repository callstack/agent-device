import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
  @MainActor
  func testBlockingModalSnapshotPreservesNativeSwitchValues() throws {
    app.launchArguments = ["--agent-device-native-states"]
    app.launch()
    defer { app.terminate() }
    XCTAssertTrue(app.switches["native-off"].waitForFixtureExistence(timeout: appExistenceTimeout))
    let actions = try readModalActions(in: app, deadline: .distantFuture)
    let resolved = RunnerAlert(
      root: app,
      ownerApp: app,
      actions: actions,
      source: .blockingSystemModal,
      window: nil
    )
    let payload = try XCTUnwrap(try snapshotForBlockingSystemModal(resolved))
    let off = try XCTUnwrap(payload.nodes?.first { $0.identifier == "native-off" })
    let on = try XCTUnwrap(payload.nodes?.first { $0.identifier == "native-on" })
    XCTAssertEqual(off.value, "0")
    XCTAssertEqual(on.value, "1")
  }

  @MainActor
  func testBlockingModalSnapshotIncludesDisabledActions() throws {
    app.launchArguments = ["--agent-device-alert-replacement-regression", "--agent-device-alert-replacement-disabled-buttons"]
    app.launch()
    defer { app.terminate() }
    let alert = try requireResolvedAlert(within: Self.defaultAlertCommandTimeout)
    XCTAssertEqual(alert.actions.count, 2)
    for raw in [false, true] {
      let options = PresentationOptions(interactiveOnly: false, depth: nil, scope: nil, raw: raw)
      let payload = try XCTUnwrap(try snapshotForBlockingSystemModal(alert, options: options))
      let buttons = try XCTUnwrap(payload.nodes).filter { $0.type == "Button" }
      XCTAssertEqual(buttons.compactMap(\.label).sorted(), ["Cancel", "OK"], "raw=\(raw)")
      XCTAssertTrue(buttons.allSatisfy { $0.enabled == false }, "raw=\(raw)")
    }
  }
#endif
}

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
  // The fixtures below are the modal trees the #4653 report describes on a tvOS Simulator, shaped
  // as the nodes the production probe builds (an Alert root, its action buttons, its informative
  // text) and run through the production payload entry point. The frames stand in for the live
  // geometry: what these prove is the shaping rule — the alert's title and buttons, the presented
  // statement, the viewport derived from the modal's own frame — not the OS's exact pixels.

  /// The ATT alert the report's XCTest probe of com.apple.PineBoard exposed: its title, the
  /// Allow / Ask App Not to Track buttons, and focus on the focused one.
  private func attAlertFixtureNodes() -> [RawAXNode] {
    let alert = CGRect(x: 560, y: 240, width: 800, height: 600)
    func button(_ index: Int, _ label: String, y: Double, focused: Bool) -> RawAXNode {
      RawAXNode(
        index: index,
        type: "Button",
        label: label,
        identifier: nil,
        value: nil,
        rect: SnapshotRect(CGRect(x: 620, y: y, width: 680, height: 64)),
        enabled: true,
        focused: focused,
        selected: nil,
        hittable: true,
        depth: 1,
        parentIndex: 0,
        hiddenContentAbove: nil,
        hiddenContentBelow: nil
      )
    }
    return [
      RawAXNode(
        index: 0,
        type: "Alert",
        label: "Allow \"Model RN\" to Track Your Activity?",
        identifier: nil,
        value: nil,
        rect: SnapshotRect(alert),
        enabled: true,
        focused: nil,
        selected: nil,
        hittable: true,
        depth: 0,
        parentIndex: nil,
        hiddenContentAbove: nil,
        hiddenContentBelow: nil
      ),
      button(1, "Ask App Not to Track", y: 560, focused: false),
      button(2, "Allow", y: 648, focused: true),
      RawAXNode(
        index: 3,
        type: "StaticText",
        label: "Your data will be used to track your activity across apps and websites.",
        identifier: nil,
        value: nil,
        rect: SnapshotRect(CGRect(x: 620, y: 380, width: 680, height: 120)),
        enabled: true,
        focused: nil,
        selected: nil,
        hittable: false,
        depth: 1,
        parentIndex: 0,
        hiddenContentAbove: nil,
        hiddenContentBelow: nil
      ),
    ]
  }

  /// The `Open in “<App>”?` confirmation the report observed on the tvOS Simulator, in the
  /// device's language, with the open button focused.
  private func launchConfirmationFixtureNodes() -> [RawAXNode] {
    func button(_ index: Int, _ label: String, y: Double, focused: Bool) -> RawAXNode {
      RawAXNode(
        index: index,
        type: "Button",
        label: label,
        identifier: nil,
        value: nil,
        rect: SnapshotRect(CGRect(x: 620, y: y, width: 320, height: 64)),
        enabled: true,
        focused: focused,
        selected: nil,
        hittable: true,
        depth: 1,
        parentIndex: 0,
        hiddenContentAbove: nil,
        hiddenContentBelow: nil
      )
    }
    return [
      RawAXNode(
        index: 0,
        type: "Alert",
        label: "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?",
        identifier: nil,
        value: nil,
        rect: SnapshotRect(CGRect(x: 560, y: 300, width: 800, height: 480)),
        enabled: true,
        focused: nil,
        selected: nil,
        hittable: true,
        depth: 0,
        parentIndex: nil,
        hiddenContentAbove: nil,
        hiddenContentBelow: nil
      ),
      button(1, "Annuler", y: 640, focused: false),
      button(2, "Ouvrir", y: 640, focused: true),
    ]
  }

  /// A hosted ATT alert reaches the agent as an `Alert` with its title and buttons, stated as a
  /// presented surface, in both projections — the shape `snapshot` and `snapshot --raw` must show
  /// instead of the app screen behind the alert (#4653).
  func testBlockingSystemModalPayloadPresentsTheHostedAttestationAlert() throws {
    let nodes = attAlertFixtureNodes()
    for raw in [false, true] {
      let options = PresentationOptions(interactiveOnly: false, depth: nil, scope: nil, raw: raw)
      let payload = try RunnerTests.blockingSystemModalPayload(nodes: nodes, options: options)
      let presented = try XCTUnwrap(payload.nodes)
      XCTAssertEqual(payload.presentedSurface, .presented, "raw=\(raw)")
      let alert = try XCTUnwrap(presented.first { $0.type == "Alert" }, "raw=\(raw)")
      XCTAssertEqual(alert.label, "Allow \"Model RN\" to Track Your Activity?", "raw=\(raw)")
      let buttons = presented.filter { $0.type == "Button" }
      XCTAssertEqual(buttons.compactMap(\.label).sorted(), ["Allow", "Ask App Not to Track"], "raw=\(raw)")
      XCTAssertEqual(
        buttons.first { $0.label == "Allow" }?.focused, true,
        "the focused button stays marked as the probe shaped it, raw=\(raw)"
      )
    }
  }

  /// The launch confirmation the shell presents reaches the agent the same way: its own title and
  /// its two buttons of one language (#4653).
  func testBlockingSystemModalPayloadPresentsTheHostedLaunchConfirmation() throws {
    let nodes = launchConfirmationFixtureNodes()
    for raw in [false, true] {
      let options = PresentationOptions(interactiveOnly: false, depth: nil, scope: nil, raw: raw)
      let payload = try RunnerTests.blockingSystemModalPayload(nodes: nodes, options: options)
      let presented = try XCTUnwrap(payload.nodes)
      XCTAssertEqual(payload.presentedSurface, .presented, "raw=\(raw)")
      let alert = try XCTUnwrap(presented.first { $0.type == "Alert" }, "raw=\(raw)")
      XCTAssertEqual(alert.label, "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?", "raw=\(raw)")
      let buttons = presented.filter { $0.type == "Button" }
      XCTAssertEqual(buttons.compactMap(\.label).sorted(), ["Annuler", "Ouvrir"], "raw=\(raw)")
    }
  }

  /// The modal capture's viewport is the modal's own frame: the derived box that clips and
  /// contains the modal's tree. No nodes states no viewport.
  func testBlockingSystemModalViewportDerivesFromTheModalFrame() {
    XCTAssertEqual(
      RunnerTests.blockingSystemModalViewport(nodes: attAlertFixtureNodes()),
      .derived(box: CGRect(x: 560, y: 240, width: 800, height: 600))
    )
    XCTAssertEqual(
      RunnerTests.blockingSystemModalViewport(nodes: []),
      .missing(reason: .notProvided)
    )
  }

  /// The focused fact follows the host: a focus-driven host (tvOS) reports the focus its tree
  /// reads, and a position-driven host reports nothing and reads no focus at all — an iOS modal
  /// tree stays focus-free as it is today.
  func testBlockingSystemModalActionFocusedFollowsTheHostAndReadsLazily() {
    var reads = 0
    let hasFocus = { reads += 1; return true }
    XCTAssertEqual(
      RunnerTests.blockingSystemModalActionFocused(
        reportsFocus: SystemModalHost.pineboard.reportsFocusedAction, hasFocus: hasFocus
      ),
      true
    )
    XCTAssertEqual(reads, 1)
    XCTAssertNil(
      RunnerTests.blockingSystemModalActionFocused(
        reportsFocus: SystemModalHost.springboard.reportsFocusedAction, hasFocus: hasFocus
      )
    )
    XCTAssertEqual(reads, 1, "a platform that reports no focus reads none")
  }

  /// A host tree that mirrors one button lists it more than once under one identity, and the
  /// twins collapse into one action; a same-label button elsewhere, or another element type,
  /// keeps its own (#4653).
  func testModalActionDedupKeyCollapsesTwinMirrors() {
    let frame = CGRect(x: 620, y: 648, width: 680, height: 64)
    let allow = RunnerTests.modalActionDedupKey(
      elementTypeRawValue: XCUIElement.ElementType.button.rawValue, frame: frame, label: "Allow"
    )
    let twin = RunnerTests.modalActionDedupKey(
      elementTypeRawValue: XCUIElement.ElementType.button.rawValue, frame: frame, label: "Allow"
    )
    XCTAssertEqual(allow, twin, "the same button listed twice is one action")
    XCTAssertNotEqual(
      allow,
      RunnerTests.modalActionDedupKey(
        elementTypeRawValue: XCUIElement.ElementType.button.rawValue, frame: frame, label: "Ask App Not to Track"
      ),
      "a same-window sibling button is its own action"
    )
    XCTAssertNotEqual(
      allow,
      RunnerTests.modalActionDedupKey(
        elementTypeRawValue: XCUIElement.ElementType.button.rawValue,
        frame: CGRect(x: 620, y: 560, width: 680, height: 64),
        label: "Allow"
      ),
      "a same-label button at another frame is its own action"
    )
    XCTAssertNotEqual(
      allow,
      RunnerTests.modalActionDedupKey(
        elementTypeRawValue: XCUIElement.ElementType.link.rawValue, frame: frame, label: "Allow"
      ),
      "another element type is its own action"
    )
  }
}
#endif
