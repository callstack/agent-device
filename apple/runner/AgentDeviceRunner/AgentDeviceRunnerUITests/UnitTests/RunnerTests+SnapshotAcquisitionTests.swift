#if AGENT_DEVICE_RUNNER_UNIT_TESTS
import XCTest
import AgentDeviceSnapshotPresentation

/// Snapshot attributes shared by query-predicate and capture-plan fixtures.
@MainActor
final class ElementAttributesFixture: NSObject, XCUIElementSnapshot {
  let elementType: XCUIElement.ElementType
  let frame: CGRect
  let label: String
  let children: [XCUIElementSnapshot]
  let identifier: String
  @objc let displayID: NSNumber?
  @objc let isRemote: Bool
  let textValue: Any?

  init(_ elementType: XCUIElement.ElementType, _ frame: CGRect, label: String = "", identifier: String = "", children: [XCUIElementSnapshot] = [], displayID: NSNumber? = nil, value: Any? = nil, isRemote: Bool = false) {
    self.elementType = elementType
    self.frame = frame
    self.label = label
    self.children = children
    self.identifier = identifier
    self.displayID = displayID
    self.isRemote = isRemote
    self.textValue = value
  }

  var value: Any? { textValue }
  var title: String { "" }
  var isEnabled: Bool { true }
  var horizontalSizeClass: XCUIElement.SizeClass { .unspecified }
  var verticalSizeClass: XCUIElement.SizeClass { .unspecified }
  var placeholderValue: String? { nil }
  var isSelected: Bool { false }
  @objc var hasFocus = false
  var dictionaryRepresentation: [XCUIElement.AttributeName: Any] { [:] }
}

extension RunnerTests {
  private static let containerFrame = CGRect(x: 20, y: 800, width: 360, height: 31)

  /// A snapshot frame is in window content space, so only a full-screen window at the origin may stand
  /// in for the live window read. A placed iPad window's content frame starts at the origin too, so
  /// AXRuntime's full-screen frame is what tells the two apart.
  func testSnapshotViewportUsesOnlyAFullScreenWindowAtTheOrigin() {
    let screen = CGRect(x: 0, y: 0, width: 440, height: 956)
    XCTAssertEqual(Self.fullScreenWindowFrame(windowFrames: [screen], fullScreenFrame: screen), screen)
    XCTAssertEqual(
      Self.fullScreenWindowFrame(windowFrames: [.zero, screen], fullScreenFrame: screen),
      screen,
      "an unmeasured window is skipped, as the live read skips it"
    )

    let ipadScreen = CGRect(x: 0, y: 0, width: 1032, height: 1376)
    let liveRead: [(name: String, windows: [CGRect], fullScreen: CGRect)] = [
      ("not full screen", [screen], .null),
      ("placed iPad window", [CGRect(x: 0, y: 0, width: 375, height: 575)], ipadScreen),
      ("offset window", [CGRect(x: 0, y: 20, width: 440, height: 956)], screen),
      ("landscape window", [CGRect(x: 0, y: 0, width: 956, height: 440)], screen),
      ("first usable window is not the screen", [CGRect(x: 0, y: 0, width: 320, height: 480), screen], screen),
      ("no window", [], screen),
    ]
    for testCase in liveRead {
      XCTAssertNil(
        Self.fullScreenWindowFrame(windowFrames: testCase.windows, fullScreenFrame: testCase.fullScreen),
        testCase.name
      )
    }
  }

  @MainActor
  func testCollapsedTabCandidatePredicateMatchesLabeledCandidatesCenteredInAContainer() {
    var matched: [String] = []
    let predicate = Self.collapsedTabCandidatePredicate(containerFrames: [
      CGRect(x: 0, y: 0, width: 400, height: 50),
      Self.containerFrame,
    ]) { matched.append($0.label) }

    XCTAssertTrue(predicate.evaluate(with: ElementAttributesFixture(.button, CGRect(x: 30, y: 800, width: 100, height: 30), label: "Left")))
    XCTAssertTrue(predicate.evaluate(with: ElementAttributesFixture(.staticText, CGRect(x: 10, y: 10, width: 80, height: 20), label: "Home")))
    XCTAssertEqual(matched, ["Left", "Home"], "every accepted element's attributes reach the caller")
  }

  @MainActor
  func testCollapsedTabPredicateRequiresNonblankContent() {
    let item = CGRect(x: 30, y: 800, width: 100, height: 30)
    var matched: [String] = []
    let predicate = Self.collapsedTabCandidatePredicate(containerFrames: [Self.containerFrame]) {
      matched.append($0.value as? String ?? "")
    }
    XCTAssertFalse(predicate.evaluate(with: ElementAttributesFixture(.button, item, value: " \n ")))
    XCTAssertTrue(predicate.evaluate(with: ElementAttributesFixture(.button, item, value: " Home ")))
    XCTAssertEqual(matched, [" Home "])
  }

  @MainActor
  func testCollapsedTabCandidatePredicateRefusesTheContainerOtherTypesAndOutsiders() {
    // Closest negatives, each labeled unless it tests content: the container's own frame and a
    // wrapper centered on it, both too large; an unlabeled view over it; a non-candidate type over
    // it; and a candidate overlapping it with its center outside.
    var matched: [String] = []
    let predicate = Self.collapsedTabCandidatePredicate(containerFrames: [Self.containerFrame]) {
      matched.append($0.label)
    }
    let item = CGRect(x: 30, y: 800, width: 100, height: 30)

    XCTAssertFalse(predicate.evaluate(with: ElementAttributesFixture(.other, Self.containerFrame, label: "Volume")))
    XCTAssertFalse(predicate.evaluate(with: ElementAttributesFixture(.other, CGRect(x: 0, y: 515, width: 400, height: 600), label: "Sheet")))
    XCTAssertFalse(predicate.evaluate(with: ElementAttributesFixture(.other, item, label: "  ")))
    XCTAssertFalse(predicate.evaluate(with: ElementAttributesFixture(.image, item, label: "Left")))
    XCTAssertFalse(predicate.evaluate(with: ElementAttributesFixture(.button, CGRect(x: 30, y: 780, width: 100, height: 30), label: "Left")))
    XCTAssertEqual(matched, [], "a refused element's attributes are not recorded")
  }

  /// The Limrun provider applies the same geometry to its tab bar hit-tests and reads this table too.
  @MainActor
  func testCollapsedTabGeometryMatchesGoldenFixture() throws {
    let fixtureURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("contracts/fixtures/ios-collapsed-tab-geometry.json")
    let fixture = try JSONDecoder().decode(CollapsedTabGeometryFixture.self, from: Data(contentsOf: fixtureURL))
    XCTAssertFalse(fixture.containers.isEmpty)
    XCTAssertFalse(fixture.candidates.isEmpty)
    XCTAssertFalse(fixture.rows.isEmpty)
    for row in fixture.containers {
      XCTAssertEqual(isCollapsedTabContainer(ElementAttributesFixture(.tabBar, row.frame.cgRect)), row.expected, row.name)
    }
    for row in fixture.candidates {
      XCTAssertEqual(
        Self.isCollapsedTabCandidate(type: .button, frame: row.frame.cgRect, in: row.container.cgRect),
        row.expected, row.name
      )
    }
    for row in fixture.rows {
      XCTAssertEqual(
        Self.collapsedTabRowFits(midpoints: row.midpoints, containerHeight: row.container.height),
        row.expected, row.name
      )
    }
  }

  // #5641: the XCTest tree and query backends publish the value the platform reported, the way
  // the simulator AX bridge does: whitespace-only padding is kept, and only an empty value reads
  // as no value. Trimming here made a `UITextView` holding " Hi there " unreadable from the runner
  // while the bridge read it verbatim, so a client mixing the two readers resolved no match.
  @MainActor
  func testValueTextPublishesTheReportedValueVerbatimAndNilOnlyWhenEmpty() {
    XCTAssertEqual(Self.valueText(" Hi there "), " Hi there ")
    XCTAssertEqual(Self.valueText(" "), " ", "a whitespace-only value is a value, as the bridge reports it")
    XCTAssertEqual(Self.valueText("ada@example.test"), "ada@example.test")
    XCTAssertNil(Self.valueText(nil))
    XCTAssertNil(Self.valueText(""))
  }

  /// The tree backend's node publication: a text view holding a padded value keeps its padding, an
  /// empty one publishes no value, and unrelated labels and selection still ride along.
  @MainActor
  func testEvaluateSnapshotPublishesThePaddedValueAndKeepsTheNodeFacts() {
    let frame = CGRect(x: 16, y: 200, width: 370, height: 44)
    let padded = ElementAttributesFixture(.textView, frame, label: "Bio", value: " Hi there ")
    let paddedEvaluation = evaluateSnapshot(padded)
    XCTAssertEqual(paddedEvaluation.valueText, " Hi there ")
    XCTAssertEqual(paddedEvaluation.label, "Bio")
    let paddedNode = makeSnapshotNode(
      snapshot: padded, evaluation: paddedEvaluation, depth: 0, index: 0, parentIndex: nil)
    XCTAssertEqual(paddedNode.value, " Hi there ")
    XCTAssertEqual(paddedNode.label, "Bio")

    let empty = ElementAttributesFixture(.textField, frame, label: "Email", identifier: "login.email")
    let emptyEvaluation = evaluateSnapshot(empty)
    XCTAssertNil(emptyEvaluation.valueText)
    let emptyNode = makeSnapshotNode(
      snapshot: empty, evaluation: emptyEvaluation, depth: 0, index: 0, parentIndex: nil)
    XCTAssertNil(emptyNode.value)
    XCTAssertEqual(emptyNode.label, "Email")
  }

  /// #5641: an unlabelled text input is named by its own label only. Aggregating the value or a
  /// descendant's label named an empty `UITextView` after its scroll indicator ("Vertical scroll
  /// bar, 1 page") or its trimmed text, while the bridge reported the same field with no label, so
  /// a client re-finding the field by role, identifier, label and value found no match.
  @MainActor
  func testUnlabelledTextInputsAreNamedByTheirOwnLabelOnlyInTheTreeBackend() {
    let frame = CGRect(x: 16, y: 200, width: 370, height: 44)
    // The #5641 shape: an empty, unlabelled text view with scroll-indicator children.
    let emptyWithScrollChildren = ElementAttributesFixture(
      .textView,
      frame,
      children: [
        ElementAttributesFixture(.other, frame, label: "Vertical scroll bar, 1 page")
      ]
    )
    let emptyEvaluation = evaluateSnapshot(emptyWithScrollChildren)
    XCTAssertEqual(emptyEvaluation.label, "", "no own label publishes no label, never a child's")
    let emptyNode = makeSnapshotNode(
      snapshot: emptyWithScrollChildren, evaluation: emptyEvaluation, depth: 0, index: 0, parentIndex: nil)
    XCTAssertNil(emptyNode.label)

    // An unlabelled field holding text is not named by its value.
    let unlabelledWithValue = ElementAttributesFixture(.textField, frame, value: "typed text")
    let valueEvaluation = evaluateSnapshot(unlabelledWithValue)
    XCTAssertEqual(valueEvaluation.label, "")
    let valueNode = makeSnapshotNode(
      snapshot: unlabelledWithValue, evaluation: valueEvaluation, depth: 0, index: 0, parentIndex: nil)
    XCTAssertNil(valueNode.label)

    // A labelled input keeps its own label, trimmed of surrounding whitespace only for emptiness;
    // selection and focus are unaffected.
    let labelled = ElementAttributesFixture(.searchField, frame, label: "Search")
    labelled.hasFocus = true
    let labelledEvaluation = evaluateSnapshot(labelled)
    XCTAssertEqual(labelledEvaluation.label, "Search")
    XCTAssertTrue(labelledEvaluation.focused)
    XCTAssertFalse(labelledEvaluation.selected)
  }

  /// Only text entries are named by their own label; every other element keeps the aggregated
  /// label: its own, else a trimmed value, else a labelled descendant's.
  @MainActor
  func testNonTextEntryElementsKeepTheAggregatedLabel() {
    let frame = CGRect(x: 16, y: 200, width: 370, height: 44)
    let button = ElementAttributesFixture(
      .button,
      frame,
      children: [
        ElementAttributesFixture(.staticText, frame, label: "Sign in")
      ]
    )
    XCTAssertEqual(evaluateSnapshot(button).label, "Sign in")

    var nested = ElementAttributesFixture(.staticText, frame, label: "Deep text")
    for _ in 0..<4 {
      nested = ElementAttributesFixture(.other, frame, children: [nested])
    }
    XCTAssertEqual(evaluateSnapshot(nested).label, "Deep text")
    let outer = ElementAttributesFixture(.button, frame, children: [nested])
    XCTAssertEqual(evaluateSnapshot(outer).label, "")

    let valuedCell = ElementAttributesFixture(.cell, frame, value: " 42 ")
    XCTAssertEqual(evaluateSnapshot(valuedCell).label, "42", "the value fallback is trimmed")
  }

  @MainActor
  private func regularTreeFixture(_ window: XCUIElementSnapshot) -> (SnapshotTraversalContext, CaptureHint) {
    let context = SnapshotTraversalContext(
      queryRoot: app, rootSnapshot: window, rootReadDuration: 0,
      viewport: .missing(reason: .notProvided), keyboardBand: nil
    )
    let hint = CaptureHint(
      projection: .regular, depth: nil, regularPresentedDepth: nil, interactiveOnly: false, customActions: false
    )
    return (context, hint)
  }

  /// The unlabelled rule reaches the full regular walk, not just the per-node evaluation: the
  /// empty text view with its scroll-indicator child survives the fold unnamed and without value.
  @MainActor
  func testRegularTreeWalkPublishesUnlabelledTextInputsUnnamed() throws {
    let frame = CGRect(x: 0, y: 0, width: 390, height: 844)
    let textView = ElementAttributesFixture(
      .textView,
      CGRect(x: 16, y: 200, width: 358, height: 300),
      children: [
        ElementAttributesFixture(.other, CGRect(x: 360, y: 200, width: 12, height: 300), label: "Vertical scroll bar, 1 page")
      ]
    )
    let window = ElementAttributesFixture(.window, frame, children: [textView])
    let (context, hint) = regularTreeFixture(window)
    let capture = try recursiveTreeSnapshotAcquisition(
      context: context, policy: .fullBounds, hint: hint, processingDeadline: .distantFuture
    )
    let nodes = capture.acquisition.nodes
    let published = try XCTUnwrap(nodes.first { $0.type == "TextView" })
    XCTAssertNil(published.label, "an unlabelled text view is not named after its value or a child")
    XCTAssertNil(published.value)
    XCTAssertEqual(nodes.compactMap(\.label), ["Vertical scroll bar, 1 page"], "the child keeps its own label")
  }

  @MainActor
  func testRegularTraversalForwardsDuplicateFocusOnlyOnTvOSAndReparentsChildren() throws {
    let frame = CGRect(x: 40, y: 80, width: 80, height: 100)
    let detail = ElementAttributesFixture(.staticText, frame, label: "Detail")
    let duplicate = ElementAttributesFixture(.other, frame, label: "Tile", children: [detail])
    duplicate.hasFocus = true
    let tile = ElementAttributesFixture(.other, frame, label: "Tile", children: [duplicate])
    let window = ElementAttributesFixture(.window, frame, label: "Window", children: [tile])
    let (context, hint) = regularTreeFixture(window)
    for policy in [RegularSnapshotTree.Policy.tvOS, .fullBounds, .originOnly] {
      let capture = try recursiveTreeSnapshotAcquisition(
        context: context, policy: policy, hint: hint, processingDeadline: .distantFuture
      )
      let nodes = capture.acquisition.nodes
      XCTAssertEqual(nodes.compactMap(\.label), ["Window", "Tile", "Detail"], policy.rawValue)
      let survivor = try XCTUnwrap(nodes.first { $0.label == "Tile" })
      XCTAssertEqual(survivor.focused == true, policy == .tvOS, policy.rawValue)
      let child = try XCTUnwrap(nodes.first { $0.label == "Detail" })
      XCTAssertEqual(child.parentIndex, survivor.index, policy.rawValue)
    }
  }

  private static let remoteSheetScreen = CGRect(x: 0, y: 0, width: 430, height: 932)
  private static let remoteSheetHostFrame = CGRect(x: 0, y: 135, width: 430, height: 797)
  private static let remoteSheetLocalFrame = CGRect(x: 0, y: 0, width: 430, height: 797)

  @MainActor
  private func captureRemoteSheetNodes(
    buildWindowChildren: (ElementAttributesFixture) -> [XCUIElementSnapshot]
  ) throws -> (nodes: [RawAXNode], normalized: [RawAXNode], remoteRoot: RawAXNode, search: RawAXNode) {
    let searchField = ElementAttributesFixture(
      .searchField, CGRect(x: 16, y: 705, width: 398, height: 44), identifier: "sheet-search", isRemote: true
    )
    let remoteRoot = ElementAttributesFixture(
      .other, Self.remoteSheetLocalFrame, children: [searchField], isRemote: true
    )
    let window = ElementAttributesFixture(
      .window, Self.remoteSheetScreen, children: buildWindowChildren(remoteRoot)
    )
    let root = ElementAttributesFixture(
      .application, Self.remoteSheetScreen, label: "App", children: [window]
    )
    let context = SnapshotTraversalContext(
      queryRoot: app, rootSnapshot: root, rootReadDuration: 0,
      viewport: .reported(box: Self.remoteSheetScreen, interfaceOrientation: RunnerInterfaceOrientation.portrait),
      keyboardBand: nil
    )
    let hint = CaptureHint(
      projection: .regular, depth: nil, regularPresentedDepth: nil, interactiveOnly: false, customActions: false
    )
    let capture = try recursiveTreeSnapshotAcquisition(
      context: context, policy: .fullBounds, hint: hint, processingDeadline: .distantFuture
    )
    let nodes = capture.acquisition.nodes
    let normalized = SnapshotGeometrySpace.normalized(
      nodes: nodes,
      viewport: capture.acquisition.viewport
    )
    let rawSearch = try XCTUnwrap(nodes.first { $0.type == "SearchField" })
    let remoteRootNode = try XCTUnwrap(nodes.first { $0.index == rawSearch.parentIndex })
    let search = try XCTUnwrap(normalized.first { $0.type == "SearchField" })
    return (nodes, normalized, remoteRootNode, search)
  }

  /// When `RegularSnapshotTree` deduplicates the `AXRemoteElement` bridge against a full-screen
  /// wrapper, the remote subtree still translates by its non-remote host sheet origin.
  @MainActor
  func testRegularTreeWalkTranslatesRemoteSheetSubtreeAcrossDeduplicatedBridge() throws {
    let captured = try captureRemoteSheetNodes { remoteRoot in
      let axRemoteBridge = ElementAttributesFixture(.other, Self.remoteSheetScreen, children: [remoteRoot])
      let sheet = ElementAttributesFixture(.other, Self.remoteSheetHostFrame, children: [axRemoteBridge])
      return [ElementAttributesFixture(.other, Self.remoteSheetScreen, children: [sheet])]
    }
    let sheetNode = try XCTUnwrap(
      captured.nodes.first { $0.rect == SnapshotRect(Self.remoteSheetHostFrame) }
    )
    XCTAssertEqual(
      captured.remoteRoot.parentIndex,
      sheetNode.index,
      "remote root must be reparented directly to sheet after deduplicating the bridge"
    )
    XCTAssertEqual(captured.search.rect, SnapshotRect(x: 16, y: 840, width: 398, height: 44))
  }

  /// When sibling containers have identical unlabelled sheet hosts AND a dropped full-screen bridge,
  /// `droppedParentIndices` preserves every dropped twin nearest-first without altering `parentIndex`.
  @MainActor
  func testRegularTreeWalkTranslatesRemoteRootUnderDeduplicatedSiblingSheetHost() throws {
    let captured = try captureRemoteSheetNodes { remoteRoot in
      let hostA = ElementAttributesFixture(.other, Self.remoteSheetHostFrame)
      let containerA = ElementAttributesFixture(.other, Self.remoteSheetScreen, children: [hostA])
      let bridgeB = ElementAttributesFixture(.other, Self.remoteSheetScreen, children: [remoteRoot])
      let hostB = ElementAttributesFixture(.other, Self.remoteSheetHostFrame, children: [bridgeB])
      let containerB = ElementAttributesFixture(.other, Self.remoteSheetScreen, children: [hostB])
      return [containerA, containerB]
    }
    let windowNode = try XCTUnwrap(captured.nodes.first { $0.type == "Window" })
    let containerANode = try XCTUnwrap(
      captured.nodes.first { $0.rect == SnapshotRect(Self.remoteSheetScreen) && $0.type == "Other" }
    )
    let hostANode = try XCTUnwrap(
      captured.nodes.first { $0.rect == SnapshotRect(Self.remoteSheetHostFrame) && $0.type == "Other" }
    )
    XCTAssertEqual(captured.remoteRoot.parentIndex, windowNode.index)
    XCTAssertEqual(captured.remoteRoot.droppedParentIndices, [containerANode.index, hostANode.index, containerANode.index])
    XCTAssertEqual(captured.search.rect, SnapshotRect(x: 16, y: 840, width: 398, height: 44))
    XCTAssertEqual(captured.search.hittable, true)
  }

  /// A dropped bridge whose twin lives under a different branch must never import the twin's
  /// ancestors (host A's origin must not leak into content presented under host B).
  @MainActor
  func testDroppedBridgeTwinDoesNotImportAnotherBranchsHostOrigin() throws {
    let screen = CGRect(x: 0, y: 0, width: 800, height: 900)
    let hostA = CGRect(x: 100, y: 200, width: 400, height: 500)
    let hostB = CGRect(x: 300, y: 300, width: 400, height: 500)
    let nodes = [
      RawAXNode(index: 0, type: "Window", label: nil, identifier: nil, value: nil, rect: SnapshotRect(screen), enabled: true, focused: nil, selected: nil, hittable: false, depth: 0, parentIndex: nil, hiddenContentAbove: nil, hiddenContentBelow: nil),
      RawAXNode(index: 1, type: "Other", label: nil, identifier: nil, value: nil, rect: SnapshotRect(hostA), enabled: true, focused: nil, selected: nil, hittable: false, depth: 1, parentIndex: 0, hiddenContentAbove: nil, hiddenContentBelow: nil),
      RawAXNode(index: 2, type: "Other", label: nil, identifier: nil, value: nil, rect: SnapshotRect(screen), enabled: true, focused: nil, selected: nil, hittable: false, depth: 2, parentIndex: 1, hiddenContentAbove: nil, hiddenContentBelow: nil),
      RawAXNode(index: 3, type: "Other", label: nil, identifier: nil, value: nil, rect: SnapshotRect(hostB), enabled: true, focused: nil, selected: nil, hittable: false, depth: 1, parentIndex: 0, hiddenContentAbove: nil, hiddenContentBelow: nil),
      RawAXNode(index: 4, type: "Other", label: nil, identifier: nil, value: nil, rect: SnapshotRect(x: 0, y: 0, width: 400, height: 500), enabled: true, focused: nil, selected: nil, hittable: false, depth: 2, parentIndex: 3, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true, droppedParentIndices: [2]),
      RawAXNode(index: 5, type: "TextField", label: "Field", identifier: nil, value: nil, rect: SnapshotRect(x: 16, y: 405, width: 200, height: 40), enabled: true, focused: nil, selected: nil, hittable: false, depth: 3, parentIndex: 4, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
    ]
    let normalized = SnapshotGeometrySpace.normalized(
      nodes: nodes,
      viewport: .reported(box: screen, interfaceOrientation: RunnerInterfaceOrientation.portrait)
    )
    XCTAssertEqual(normalized[5].rect, SnapshotRect(x: 316, y: 705, width: 200, height: 40))
  }
}

private struct CollapsedTabGeometryFixture: Decodable {
  struct Rect: Decodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    var cgRect: CGRect { CGRect(x: x, y: y, width: width, height: height) }
  }
  struct Container: Decodable {
    let name: String
    let frame: Rect
    let expected: Bool
  }
  struct Candidate: Decodable {
    let name: String
    let container: Rect
    let frame: Rect
    let expected: Bool
  }
  struct Row: Decodable {
    let name: String
    let container: Rect
    let midpoints: [Double]
    let expected: Bool
  }
  let containers: [Container]
  let candidates: [Candidate]
  let rows: [Row]
}
#endif
