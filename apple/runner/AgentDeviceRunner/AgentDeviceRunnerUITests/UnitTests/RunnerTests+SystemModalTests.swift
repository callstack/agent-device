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
  // as the nodes the production probe builds and run through the production payload entry point.
  // The frames stand in for the live geometry: what these prove is the shaping rule, not the OS's
  // exact pixels.

  /// One fixture node, shaped as the probe shapes every modal node: an enabled node at its frame,
  /// the root at depth 0 and everything else a child of it.
  private func fixtureNode(
    _ index: Int,
    type: String,
    label: String,
    rect: CGRect,
    focused: Bool? = nil,
    hittable: Bool = true
  ) -> RawAXNode {
    RawAXNode(
      index: index,
      type: type,
      label: label,
      identifier: nil,
      value: nil,
      rect: SnapshotRect(rect),
      enabled: true,
      focused: focused,
      selected: nil,
      hittable: hittable,
      depth: index == 0 ? 0 : 1,
      parentIndex: index == 0 ? nil : 0,
      hiddenContentAbove: nil,
      hiddenContentBelow: nil
    )
  }

  /// The ATT alert the report's XCTest probe of com.apple.PineBoard exposed: its title, the
  /// Allow / Ask App Not to Track buttons, its informative text, and focus on the focused one.
  private func attAlertFixtureNodes() -> [RawAXNode] {
    [
      fixtureNode(0, type: "Alert", label: "Allow \"Model RN\" to Track Your Activity?", rect: CGRect(x: 560, y: 240, width: 800, height: 600)),
      fixtureNode(1, type: "Button", label: "Ask App Not to Track", rect: CGRect(x: 620, y: 560, width: 680, height: 64), focused: false),
      fixtureNode(2, type: "Button", label: "Allow", rect: CGRect(x: 620, y: 648, width: 680, height: 64), focused: true),
      fixtureNode(3, type: "StaticText", label: "Your data will be used to track your activity across apps and websites.", rect: CGRect(x: 620, y: 380, width: 680, height: 120), hittable: false),
    ]
  }

  /// The `Open in “<App>”?` confirmation the report observed on the tvOS Simulator, in the
  /// device's language, with the open button focused.
  private func launchConfirmationFixtureNodes() -> [RawAXNode] {
    [
      fixtureNode(0, type: "Alert", label: "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?", rect: CGRect(x: 560, y: 300, width: 800, height: 480)),
      fixtureNode(1, type: "Button", label: "Annuler", rect: CGRect(x: 620, y: 640, width: 320, height: 64), focused: false),
      fixtureNode(2, type: "Button", label: "Ouvrir", rect: CGRect(x: 620, y: 640, width: 320, height: 64), focused: true),
    ]
  }

  /// The shape every hosted modal must present, in both projections: a stated presented surface,
  /// the alert's own title, its buttons, its informative text when the scenario carries one, and —
  /// when the scenario names one — the single button that stays marked focused (#4653).
  private func assertHostedModalPayload(
    _ nodes: [RawAXNode],
    alertLabel: String,
    buttonLabels: [String],
    informativeLabel: String? = nil,
    focusedButtonLabel: String? = nil
  ) throws {
    for raw in [false, true] {
      let options = PresentationOptions(interactiveOnly: false, depth: nil, scope: nil, raw: raw)
      let payload = try RunnerTests.blockingSystemModalPayload(nodes: nodes, options: options)
      let presented = try XCTUnwrap(payload.nodes)
      XCTAssertEqual(payload.presentedSurface, .presented, "raw=\(raw)")
      let alert = try XCTUnwrap(presented.first { $0.type == "Alert" }, "raw=\(raw)")
      XCTAssertEqual(alert.label, alertLabel, "raw=\(raw)")
      let buttons = presented.filter { $0.type == "Button" }
      XCTAssertEqual(buttons.compactMap(\.label).sorted(), buttonLabels, "raw=\(raw)")
      if let informativeLabel {
        let informative = try XCTUnwrap(presented.first { $0.type == "StaticText" }, "raw=\(raw)")
        XCTAssertEqual(informative.label, informativeLabel, "raw=\(raw)")
      }
      if let focusedButtonLabel {
        XCTAssertEqual(
          buttons.filter { $0.focused == true }.compactMap(\.label), [focusedButtonLabel],
          "the focused button stays marked as the probe shaped it, raw=\(raw)"
        )
      }
    }
  }

  /// A hosted ATT alert reaches the agent as an `Alert` with its title, buttons, and informative
  /// text, stated as a presented surface — the shape `snapshot` and `snapshot --raw` must show
  /// instead of the app screen behind the alert.
  func testBlockingSystemModalPayloadPresentsTheHostedAttestationAlert() throws {
    try assertHostedModalPayload(
      attAlertFixtureNodes(),
      alertLabel: "Allow \"Model RN\" to Track Your Activity?",
      buttonLabels: ["Allow", "Ask App Not to Track"],
      informativeLabel: "Your data will be used to track your activity across apps and websites.",
      focusedButtonLabel: "Allow"
    )
  }

  /// The launch confirmation the shell presents reaches the agent the same way: its own title and
  /// its two buttons of one language (#4653).
  func testBlockingSystemModalPayloadPresentsTheHostedLaunchConfirmation() throws {
    try assertHostedModalPayload(
      launchConfirmationFixtureNodes(),
      alertLabel: "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?",
      buttonLabels: ["Annuler", "Ouvrir"]
    )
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

  func testPineBoardFocusHintNeverBecomesAnAnswerOrTransfersFocus() throws {
    let ask = CGRect(x: 740, y: 684, width: 440, height: 66)
    let allow = CGRect(x: 740, y: 766, width: 440, height: 66)
    let hint = CGRect(x: 894, y: 588.4, width: 132, height: 53.2)
    let root = fixtureNode(0, type: "Alert", label: "Track?", rect: CGRect(x: 709, y: 217.5, width: 502, height: 645.5))
    for focused in [3, 1, 2] {
      let candidates = [
        fixtureNode(1, type: "Button", label: "Ask App Not to Track", rect: ask, focused: focused == 1),
        fixtureNode(2, type: "Button", label: "Allow", rect: allow, focused: focused == 2),
        fixtureNode(3, type: "Button", label: "Select:", rect: hint, focused: focused == 3),
      ].map { (element: $0, frame: $0.rect.cgRect, label: $0.label ?? "") }
      let actions = Self.modalActionElements(candidates, type: .button, host: .pineboard)
      XCTAssertEqual(actions.compactMap(\.label), ["Ask App Not to Track", "Allow"])
      for raw in [false, true] {
        let options = PresentationOptions(interactiveOnly: false, depth: nil, scope: nil, raw: raw)
        let payload = try Self.blockingSystemModalPayload(nodes: [root] + actions, options: options)
        let buttons = try XCTUnwrap(payload.nodes).filter { $0.type == "Button" }
        XCTAssertEqual(buttons.compactMap(\.focused), [focused == 1, focused == 2])
      }
      XCTAssertEqual(Self.modalActionElements(candidates, type: .button, host: .springboard).count, 3)
      XCTAssertEqual(Self.modalActionElements(candidates, type: .button, host: nil).count, 3)
    }
  }

  func testPineBoardKeepsARealSelectButtonAndTheLaunchChoices() {
    let row = CGRect(x: 740, y: 684, width: 440, height: 66)
    let choices = [
      (element: "Open", frame: row, label: "Open"),
      (element: "Cancel", frame: row.offsetBy(dx: 0, dy: 82), label: "Cancel"),
    ]
    XCTAssertEqual(Self.modalActionElements(choices, type: .button, host: .pineboard), ["Open", "Cancel"])
    let buttons = [(element: "Select:", frame: row.offsetBy(dx: 0, dy: -82), label: "Select:")] + choices
    XCTAssertEqual(Self.modalActionElements(buttons, type: .button, host: .pineboard), ["Select:", "Open", "Cancel"])
    let small = CGRect(x: 894, y: 588.4, width: 132, height: 53.2)
    let other = [(element: "More:", frame: small, label: "More:")] + choices
    XCTAssertEqual(Self.modalActionElements(other, type: .button, host: .pineboard), ["More:", "Open", "Cancel"])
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
