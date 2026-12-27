import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
  func testPrivateAXPublishesAnElementListedTwiceUnderOneParentOnce() {
    let search = RepeatSnapshot("Search", element: RepeatElement(3))
    let dictate = { RepeatSnapshot("Dictate", element: RepeatElement(1), children: [RepeatSnapshot("mic")]) }
    XCTAssertEqual(publishedTree([dictate(), search, dictate()]), "App[Dictate[mic] Search]")
    // The rule holds at every level, and a repeat inside a repeat does not hide the outer one.
    let group = { (children: [RepeatSnapshot]) in RepeatSnapshot("Group", element: RepeatElement(2), children: children) }
    XCTAssertEqual(
      publishedTree([group([dictate(), dictate()]), group([dictate()])]), "App[Group[Dictate[mic]]]")
  }

  func testPrivateAXKeepsSiblingsWithoutOneProvenElement() {
    let dictate = { (element: RepeatElement?) in RepeatSnapshot("Dictate", element: element) }
    XCTAssertEqual(
      publishedTree([dictate(RepeatElement(1)), dictate(RepeatElement(2))]), "App[Dictate Dictate]",
      "distinct references")
    XCTAssertEqual(publishedTree([dictate(nil), dictate(nil)]), "App[Dictate Dictate]", "no reference")
    XCTAssertEqual(
      publishedTree([
        RepeatSnapshot("Left", children: [dictate(RepeatElement(1))]),
        RepeatSnapshot("Right", children: [dictate(RepeatElement(1))]),
      ]), "App[Left[Dictate] Right[Dictate]]", "two parents")
  }

  func testPrivateAXKeepsOneElementReadWithDifferentContent() {
    let read = { (label: String, children: [RepeatSnapshot]) in
      RepeatSnapshot(label, element: RepeatElement(1), children: children)
    }
    XCTAssertEqual(publishedTree([read("Dictate", []), read("Stop", [])]), "App[Dictate Stop]")
    // Neither content is known to be current, so the repeat stays ambiguous.
    XCTAssertEqual(
      publishedTree([read("Dictate", []), read("Stop", []), read("Dictate", [])]), "App[Dictate Stop Dictate]")
    XCTAssertEqual(
      publishedTree([read("Dictate", [RepeatSnapshot("idle")]), read("Dictate", [RepeatSnapshot("listening")])]),
      "App[Dictate[idle] Dictate[listening]]")
  }

  /// Two equal frontiers can receive different descendants from their own follow-up requests.
  func testPrivateAXComparesRepeatsAfterFrontierExtension() {
    let list = { RepeatSnapshot("List", element: RepeatElement(1)) }
    XCTAssertEqual(
      publishedTree([list(), list()], extensions: [["first"], ["second"]]), "App[List[first] List[second]]")
    XCTAssertEqual(publishedTree([list(), list()], extensions: [["same"], ["same"]]), "App[List[same]]")
  }

  func testPrivateAXReadsActionsOnceAndLeavesBudgetForDistinctElements() {
    let card = { RepeatSnapshot("Card", element: RepeatElement(1)) }
    let other = RepeatSnapshot("Card", element: RepeatElement(2))
    XCTAssertEqual(
      publishedTree([card(), card(), other], actions: [["Reply"], ["Share"]], expectedCandidates: 2),
      "App[Card{Reply} Card{Share}]")
    XCTAssertEqual(
      publishedTree([card(), card(), other], actions: [[], ["Share"]], expectedCandidates: 2),
      "App[Card Card{Share}]")
  }

  func testPrivateAXPrioritizesVisibleElementsBeforeGroupingCopies() {
    let hidden = RepeatSnapshot("Hidden", element: RepeatElement(1))
    let visible = RepeatSnapshot("Visible", element: RepeatElement(2))
    let copy = RepeatSnapshot("Copy", element: RepeatElement(1))
    visible.frame = CGRect(x: 0, y: 0, width: 10, height: 10)
    copy.frame = visible.frame
    XCTAssertEqual(
      publishedTree([hidden, visible, copy], actions: [["Reply"]], expectedCandidates: 2),
      "App[Hidden Visible{Reply} Copy]")
  }

  func testPrivateAXSharesActionsAcrossParentsAndChangedCopiesAtTheLimit() {
    let first = RepeatSnapshot("Card", element: RepeatElement(1))
    let changed = RepeatSnapshot("Updated", element: RepeatElement(1))
    let group = RepeatSnapshot("Group", children: [changed])
    XCTAssertEqual(
      publishedTree([first, group], actions: [["Reply"]], expectedCandidates: 1),
      "App[Card{Reply} Group[Updated{Reply}]]")
  }

  func testPrivateAXSharesLeafActionsWithAContainerForTheSameElement() {
    let leaf = RepeatSnapshot("Card", element: RepeatElement(1))
    let container = RepeatSnapshot("Card", element: RepeatElement(1), children: [RepeatSnapshot("")])
    XCTAssertEqual(
      publishedTree([container, leaf], actions: [["Reply"]], expectedCandidates: 1),
      "App[Card{Reply}[] Card{Reply}]")
  }

  func testPrivateAXCountsEachUnresolvedLeafAndEachDistinctReference() {
    let card = { RepeatSnapshot("Card", element: RepeatElement(1)) }
    let leaves = [card(), card(), RepeatSnapshot("Missing"), RepeatSnapshot("Missing")]
    XCTAssertEqual(
      publishedTree(leaves, actions: [["Reply"]], expectedCandidates: 3),
      "App[Card{Reply} Missing Missing]")
  }

  private func publishedTree(
    _ children: [RepeatSnapshot], extensions: [[String]] = [], actions: [[String]] = [],
    expectedCandidates: Int? = nil
  ) -> String {
    let root = RepeatSnapshot("App", element: RepeatElement(0), children: children)
    root.frame = CGRect(x: 0, y: 0, width: 100, height: 100)
    let client = RepeatAXClient(
      replies: [root]
        + extensions.map { RepeatSnapshot("List", children: $0.map { RepeatSnapshot($0) }) },
      actions: actions)
    let response = RunnerAXSnapshotBridge.snapshotTree(
      withClient: client,
      target: NSObject(),
      maxDepth: extensions.isEmpty ? 10 : 2,
      maxNodes: 100,
      deepExtensionCallLimit: extensions.count,
      customActionLimit: actions.count,
      deadline: nil)
    if let expectedCandidates {
      let coverage = response[RunnerAXSnapshotCustomActionsKey] as? [String: Any]
      XCTAssertEqual(coverage?[RunnerAXSnapshotCustomActionsCandidatesKey] as? Int, expectedCandidates)
      XCTAssertEqual(coverage?[RunnerAXSnapshotCustomActionsReadKey] as? Int, actions.count)
    }
    return describe(response["root"] as? [String: Any] ?? [:])
  }

  private func describe(_ node: [String: Any]) -> String {
    XCTAssertNil(node["element"], "the native reference is not published")
    let actions = (node["actions"] as? [String]).map { "{\($0.joined(separator: ","))}" } ?? ""
    let children = (node["children"] as? [[String: Any]] ?? []).map(describe)
    let nested = children.isEmpty ? "" : "[\(children.joined(separator: " "))]"
    return "\(node["label"] as? String ?? "?")\(actions)\(nested)"
  }
}

/// Equal exactly when the token is, like XCAccessibilityElement: each read makes a new object.
private final class RepeatElement: NSObject {
  let token: Int
  init(_ token: Int) { self.token = token }
  override func isEqual(_ other: Any?) -> Bool { (other as? RepeatElement)?.token == token }
  override var hash: Int { token }
}

/// KVC-readable the way the bridge reads XCElementSnapshot.
private final class RepeatSnapshot: NSObject {
  @objc var frame: CGRect = .zero
  @objc let label: String
  @objc let accessibilityElement: RepeatElement?
  @objc let children: [RepeatSnapshot]

  init(_ label: String, element: RepeatElement? = nil, children: [RepeatSnapshot] = []) {
    self.label = label
    accessibilityElement = element
    self.children = children
  }
}

/// Stands in for the private AX client: hands out snapshot replies and custom actions in order.
private final class RepeatAXClient: NSObject {
  private var replies: [RepeatSnapshot]
  private var actions: [[String]]

  init(replies: [RepeatSnapshot], actions: [[String]]) {
    self.replies = replies
    self.actions = actions
  }

  @objc(requestSnapshotForElement:attributes:parameters:error:)
  func requestSnapshot(
    forElement element: Any, attributes: Any, parameters: [String: Any], error: NSErrorPointer
  ) -> Any? {
    replies.isEmpty ? nil : replies.removeFirst()
  }

  @objc(attributesForElement:attributes:error:)
  func attributes(forElement element: Any, attributes: Any, error: NSErrorPointer) -> Any? {
    guard !actions.isEmpty else { return nil }
    return ["XC_kAXXCAttributeCustomActions": actions.removeFirst().map { ["CustomActionName": $0] }]
  }
}
#endif
