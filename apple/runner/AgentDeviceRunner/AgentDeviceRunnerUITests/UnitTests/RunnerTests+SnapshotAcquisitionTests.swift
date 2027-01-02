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
  @objc var hasKeyboardFocus: NSNumber?
  var dictionaryRepresentation: [XCUIElement.AttributeName: Any] { [:] }
}

extension RunnerTests {
#if os(iOS) && targetEnvironment(simulator)
  func testLitPanelRootReportsObjectiveCExceptions() {
    XCTAssertThrowsError(try readSnapshotRoot(litDisplayID: 1) {
      NSException(name: .undefinedKeyException, reason: "query", userInfo: nil).raise()
      fatalError("Expected an Objective-C exception")
    }) { error in
      XCTAssertEqual((error as? SnapshotCaptureFailure)?.code, RunnerWireErrorCode.observationUnavailable)
    }
  }

  @MainActor
  func testLitPanelQueryPreservesTheApplicationTreeAndWindowDisplay() throws {
    let field = try launchTextEntryWitness()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertNil(Self.litPanelQuery(app, litDisplayID: nil))
    let query = try XCTUnwrap(Self.litPanelQuery(app, litDisplayID: 1))
    let root = try Self.applicationRoot(from: query)
    XCTAssertEqual(root.elementType, .application)
    let identifier = field.identifier
    let window = try XCTUnwrap(root.children.first { window in
      window.elementType == .window && Self.snapshotDescendants(of: window).contains { $0.identifier == identifier }
    })
    XCTAssertNotNil(Self.snapshotDisplayID(window))
    XCTAssertThrowsError(try Self.applicationRoot(from: app.buttons)) { error in
      let failure = error as? SnapshotCaptureFailure
      XCTAssertEqual(failure?.code, RunnerWireErrorCode.observationUnavailable)
    }
  }
#endif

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

  /// When `RegularSnapshotTree` deduplicates the `AXRemoteElement` bridge against a full-screen
  /// wrapper, the remote subtree still translates by its non-remote host sheet origin.
  @MainActor
  func testRegularTreeWalkTranslatesRemoteSheetSubtreeAcrossDeduplicatedBridge() throws {
    let screen = CGRect(x: 0, y: 0, width: 430, height: 932)
    let sheetHost = CGRect(x: 0, y: 135, width: 430, height: 797)
    let remoteLocal = CGRect(x: 0, y: 0, width: 430, height: 797)
    let searchField = ElementAttributesFixture(
      .searchField, CGRect(x: 16, y: 705, width: 398, height: 44), label: "Search", isRemote: true
    )
    let remoteRoot = ElementAttributesFixture(
      .other, remoteLocal, children: [searchField], isRemote: true
    )
    let axRemoteBridge = ElementAttributesFixture(.other, screen, children: [remoteRoot])
    let sheet = ElementAttributesFixture(.other, sheetHost, children: [axRemoteBridge])
    let wrapper = ElementAttributesFixture(.other, screen, children: [sheet])
    let window = ElementAttributesFixture(.window, screen, children: [wrapper])
    let root = ElementAttributesFixture(.application, screen, label: "App", children: [window])

    let context = SnapshotTraversalContext(
      queryRoot: app, rootSnapshot: root, rootReadDuration: 0,
      viewport: .reported(box: screen, interfaceOrientation: RunnerInterfaceOrientation.portrait),
      keyboardBand: nil
    )
    let hint = CaptureHint(
      projection: .regular, depth: nil, regularPresentedDepth: nil, interactiveOnly: false, customActions: false
    )
    let capture = try recursiveTreeSnapshotAcquisition(
      context: context, policy: .fullBounds, hint: hint, processingDeadline: .distantFuture
    )
    let sheetNode = try XCTUnwrap(
      capture.acquisition.nodes.first { $0.rect == SnapshotRect(sheetHost) }
    )
    let rawSearch = try XCTUnwrap(capture.acquisition.nodes.first { $0.type == "SearchField" })
    let remoteRootNode = try XCTUnwrap(
      capture.acquisition.nodes.first { $0.index == rawSearch.parentIndex }
    )
    XCTAssertEqual(
      remoteRootNode.parentIndex,
      sheetNode.index,
      "remote root must be reparented directly to sheet after deduplicating the bridge"
    )
    let normalized = capture.acquisition.normalized().nodes
    let search = try XCTUnwrap(normalized.first { $0.type == "SearchField" })
    XCTAssertEqual(search.rect, SnapshotRect(x: 16, y: 840, width: 398, height: 44))
  }

  /// #6112: a sign-in sheet's window and content view report the same boxes as a second window. The
  /// regular walk drops them as duplicates, and the controls still publish where the raw walk does.
  @MainActor
  func testRegularTreeWalkKeepsTheSpaceOfADroppedDuplicateWindow() throws {
    let regular = try sheetControlFrames(viewport: CGRect(x: 205, y: 0, width: 410, height: 1180), raw: false)
    XCTAssertEqual(regular, [
      "Cancel": CGRect(x: 215, y: 86, width: 44, height: 44),
      "Address": CGRect(x: 225, y: 86, width: 370, height: 44),
      "Reload": CGRect(x: 564, y: 1130, width: 37, height: 36),
    ])
    XCTAssertEqual(
      regular, try sheetControlFrames(viewport: CGRect(x: 205, y: 0, width: 410, height: 1180), raw: true))
  }

  /// A dropped duplicate declares no offset at the screen origin, or when its box is the whole
  /// screen's rather than a copy of the placed window's.
  @MainActor
  func testRegularTreeWalkTranslatesNothingUnderADroppedWindowWithoutProof() throws {
    let reported = [
      "Cancel": CGRect(x: 10, y: 86, width: 44, height: 44),
      "Address": CGRect(x: 20, y: 86, width: 370, height: 44),
      "Reload": CGRect(x: 359, y: 1130, width: 37, height: 36),
    ]
    for viewport in [CGRect(x: 0, y: 0, width: 410, height: 1180), CGRect(x: 205, y: 100, width: 300, height: 900)] {
      XCTAssertEqual(try sheetControlFrames(viewport: viewport, raw: false), reported, "\(viewport)")
    }
  }

  /// A screen-space window nested in a sheet keeps its button where the platform reported it, though
  /// the walk drops that window and the button's surviving parent sits in a translated space.
  @MainActor
  func testRegularTreeWalkKeepsAScreenSpaceButtonOfADroppedNestedWindow() throws {
    let local = CGRect(x: 0, y: 0, width: 417, height: 1210)
    func overlay(_ children: [XCUIElementSnapshot]) -> ElementAttributesFixture {
      ElementAttributesFixture(
        .window, CGRect(x: 0, y: 0, width: 834, height: 1210), label: "Overlay", identifier: "overlay", children: children)
    }
    let button = ElementAttributesFixture(.button, CGRect(x: 336, y: 42, width: 44, height: 44), label: "Cancel")
    let sheet = ElementAttributesFixture(
      .other, CGRect(x: 0, y: 32, width: 417, height: 1178), label: "Sheet", children: [overlay([button])])
    func window(_ children: [XCUIElementSnapshot]) -> ElementAttributesFixture {
      ElementAttributesFixture(.window, local, label: "Window", children: [
        ElementAttributesFixture(.other, local, label: "Content", children: children),
      ])
    }
    let root = ElementAttributesFixture(
      .application, local, label: "Safari", children: [window([sheet]), window([]), overlay([])])
    for raw in [false, true] {
      XCTAssertEqual(
        try buttonFrames(root: root, viewport: CGRect(x: 270, y: 0, width: 417, height: 1210), raw: raw),
        ["Cancel": button.frame], "raw \(raw)")
    }
  }

  /// A remote sheet takes its origin from its host's box, though the walk drops that host.
  @MainActor
  func testRegularTreeWalkPlacesARemoteSheetUnderADroppedHost() throws {
    let local = CGRect(x: 0, y: 0, width: 410, height: 1180)
    let cancel = ElementAttributesFixture(
      .button, CGRect(x: 10, y: 10, width: 44, height: 44), label: "Cancel", isRemote: true)
    let remote = ElementAttributesFixture(
      .other, CGRect(x: 0, y: 0, width: 410, height: 1104), children: [cancel], isRemote: true)
    func window(_ children: [XCUIElementSnapshot]) -> ElementAttributesFixture {
      ElementAttributesFixture(.window, local, label: "Window", children: [
        ElementAttributesFixture(
          .other, CGRect(x: 205, y: 76, width: 410, height: 1104), label: "Host", identifier: "host", children: children),
      ])
    }
    let root = ElementAttributesFixture(.application, local, label: "App", children: [window([remote]), window([])])
    for raw in [false, true] {
      XCTAssertEqual(
        try buttonFrames(root: root, viewport: CGRect(x: 205, y: 0, width: 410, height: 1180), raw: raw),
        ["Cancel": CGRect(x: 215, y: 86, width: 44, height: 44)], "raw \(raw)")
    }
  }

  @MainActor
  private func sheetControlFrames(viewport: CGRect, raw: Bool) throws -> [String: CGRect] {
    let window = CGRect(x: 0, y: 0, width: 410, height: 1180)
    let controls = [
      ElementAttributesFixture(.button, CGRect(x: 10, y: 86, width: 44, height: 44), label: "Cancel"),
      ElementAttributesFixture(.button, CGRect(x: 20, y: 86, width: 370, height: 44), label: "Address"),
      ElementAttributesFixture(.button, CGRect(x: 359, y: 1130, width: 37, height: 36), label: "Reload"),
    ]
    let sheetBox = CGRect(x: 0, y: 76, width: 410, height: 1104)
    // The controls sit below the depth label aggregation reads, so both windows stay unlabeled.
    let browser = (0..<3).reduce(
      ElementAttributesFixture(.other, sheetBox, identifier: "BrowserView", children: controls)
    ) { child, _ in ElementAttributesFixture(.other, sheetBox, children: [child]) }
    // The walk visits the last window first, so the sheet's own window is the duplicate.
    let root = ElementAttributesFixture(.application, window, label: "Safari", children: [
      ElementAttributesFixture(.window, window, children: [ElementAttributesFixture(.other, window, children: [browser])]),
      ElementAttributesFixture(.window, window, children: [ElementAttributesFixture(.other, window)]),
    ])
    return try buttonFrames(root: root, viewport: viewport, raw: raw)
  }

  @MainActor
  private func buttonFrames(root: XCUIElementSnapshot, viewport: CGRect, raw: Bool) throws -> [String: CGRect] {
    let context = SnapshotTraversalContext(
      queryRoot: app, rootSnapshot: root, rootReadDuration: 0,
      viewport: .reported(box: viewport, interfaceOrientation: RunnerInterfaceOrientation.portrait),
      keyboardBand: nil
    )
    let hint = CaptureHint(
      projection: raw ? .raw : .regular, depth: nil, regularPresentedDepth: nil, interactiveOnly: false,
      customActions: false
    )
    let acquisition = raw
      ? try rawTreeSnapshotAcquisition(context: context, hint: hint)
      : try recursiveTreeSnapshotAcquisition(
        context: context, policy: .fullBounds, hint: hint, processingDeadline: .distantFuture
      ).acquisition
    return Dictionary(uniqueKeysWithValues: acquisition.normalized().nodes.filter { $0.type == "Button" }.map { ($0.label ?? "", $0.rect.cgRect) })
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
