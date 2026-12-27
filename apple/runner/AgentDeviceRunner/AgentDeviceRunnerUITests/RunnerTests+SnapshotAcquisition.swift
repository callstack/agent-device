import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  func interactiveRootNode(rect: CGRect) -> RawAXNode {
    RawAXNode(
      index: 0,
      type: "Application",
      label: nil,
      identifier: nil,
      value: nil,
      rect: SnapshotRect(rect),
      enabled: true,
      focused: nil,
      selected: nil,
      hittable: false,
      depth: 0,
      parentIndex: nil,
      hiddenContentAbove: nil,
      hiddenContentBelow: nil
    )
  }

  func interactiveRootFrame(for candidates: [RawAXNode]) -> CGRect {
    guard !candidates.isEmpty else {
      return .zero
    }
    let maxX = candidates.map { CGFloat($0.rect.x + $0.rect.width) }.max() ?? 0
    let maxY = candidates.map { CGFloat($0.rect.y + $0.rect.height) }.max() ?? 0
    return CGRect(x: 0, y: 0, width: max(1, maxX), height: max(1, maxY))
  }

  // MARK: - Snapshot Filtering

  func makeSnapshotTraversalContext(
    app: XCUIApplication,
    hint: CaptureHint,
    captureDeadline: Date = .distantFuture,
    treeCaptureSliceBudgetOverride: TimeInterval? = nil,
    litPanelSurface: LitPanelSurface? = nil
  ) throws -> SnapshotTraversalContext? {
    let treeSliceBudget = treeCaptureSliceBudgetOverride ?? treeCaptureSliceBudget
    let slice = min(treeSliceBudget, max(0.5, captureDeadline.timeIntervalSinceNow))
    let rootReadStartedAt = Date()
    guard let rootSnapshot = try captureSnapshotRootBounded(app, sliceSeconds: slice) else {
      return nil
    }
    let rootReadDuration = Date().timeIntervalSince(rootReadStartedAt)

    // The viewport and the interface orientation are one hop: geometry that arrives in the device's
    // native space can only be placed relative to the app's own frame and rotation, and asking for
    // the pair twice would read them at two different moments of a rotation. A full-screen app's
    // box comes from the root snapshot instead, so only its orientation is read live here.
    let viewport = try runMainThreadWork(
      "snapshot_viewport",
      timeout: min(1.0, max(0.1, captureDeadline.timeIntervalSinceNow)),
      timeoutError: snapshotMainThreadTimeoutError("reading snapshot viewport")
    ) {
      try self.capturedSnapshotViewport(app: app, rootSnapshot: rootSnapshot)
    }
    // Use the same tree for keyboard coverage so a later dismissal cannot invalidate the band.
    let keyboardBand = captureKeyboardBandFact(snapshot: rootSnapshot, viewport: viewport, deadline: captureDeadline)

    return SnapshotTraversalContext(
      queryRoot: app,
      rootSnapshot: rootSnapshot,
      rootReadDuration: rootReadDuration,
      viewport: viewport,
      keyboardBand: keyboardBand,
      litPanelSurface: litPanelSurface
    )
  }

  static let xCTestSnapshotTimeoutCode = RunnerPassThroughErrorCode.iosTreeCaptureTimeout

  /// Runs the blocking tree-snapshot XPC on the main thread bounded by `sliceSeconds`. On
  /// timeout the XPC keeps running on main (it cannot be cancelled); the capture is marked
  /// abandoned so plans avoid XCTest-backed tiers until it drains, the timed-out attempt
  /// penalizes the tree backend for this bundle (unless the fresh-process warmup exemption
  /// applies), and the plan moves to the platform's independent recovery tier when one exists
  /// (#1105/#1122).
  private func captureSnapshotRootBounded(
    _ element: XCUIElement,
    sliceSeconds: TimeInterval
  ) throws -> XCUIElementSnapshot? {
    if Thread.isMainThread {
      return try captureSnapshotRoot(element)
    }
    return try runMainThreadWork(
      "tree_capture",
      timeout: sliceSeconds,
      timeoutError: treeCaptureTimeoutError(sliceSeconds: sliceSeconds)
    ) {
      try self.captureSnapshotRoot(element)
    }
  }

  private func treeCaptureTimeoutError(sliceSeconds: TimeInterval) -> @Sendable () -> Error {
    {
      SnapshotCaptureFailure(
        code: Self.xCTestSnapshotTimeoutCode,
        message: "the XCTest tree capture exceeded its \(Int(sliceSeconds))s time slice",
        hint: "The capture plan will avoid or tightly bound XCTest-backed snapshot tiers on this screen."
      )
    }
  }

  func snapshotMainThreadTimeoutError(_ operation: String) -> @Sendable () -> Error {
    {
      SnapshotCaptureFailure(
        code: Self.xCTestSnapshotTimeoutCode,
        message: "timed out while \(operation) on the XCTest main thread",
        hint: "The capture plan will skip XCTest-backed snapshot tiers while the previous main-thread work drains."
      )
    }
  }

  private func captureSnapshotRoot(_ element: XCUIElement) throws -> XCUIElementSnapshot? {
    var rootSnapshot: XCUIElementSnapshot?
    var swiftErrorMessage: String?
    let exceptionMessage = RunnerObjCExceptionCatcher.catchException({
      do {
        rootSnapshot = try element.snapshot()
      } catch {
        swiftErrorMessage = describeSnapshotError(error)
      }
    })

    if let rootSnapshot {
      return rootSnapshot
    }
    let message = exceptionMessage ?? swiftErrorMessage ?? "snapshot returned no root"
    if Self.isAxIllegalArgument(message) {
      throw axSnapshotFailure(message)
    }
    return nil
  }

  /// The viewport of a capture whose root snapshot is held. A full-screen window is read from that
  /// snapshot: resolving `app.windows` live snapshots the whole app again for each read, which on a
  /// heavy screen outlasts this read's slice and leaves abandoned main-thread work that refuses the
  /// next command with `RUNNER_BUSY`. Any other window keeps the live read, because a snapshot frame
  /// is in window content space and only a full-screen window's content space is screen space.
  func capturedSnapshotViewport(app: XCUIApplication, rootSnapshot: XCUIElementSnapshot) throws -> SnapshotViewport {
    if requestLitPanel == nil,
      let frame = Self.fullScreenWindowFrame(
        windowFrames: rootSnapshot.children.filter { $0.elementType == .window }.map(\.frame),
        fullScreenFrame: Self.fullScreenFrame(of: app) {
          (try? runOnMainActor { self.commandSoleScreenSize() }.get()) ?? .zero
        }
      )
    {
      return .reported(box: frame, interfaceOrientation: capturedInterfaceOrientation(app: app))
    }
    return try safeSnapshotViewport(app: app, readingOrientation: true)
  }

  /// The first usable window frame of a snapshot, the window `resolveRunnerWindowElement` resolves,
  /// when it is exactly the full-screen proof frame, at the origin. Nil keeps the
  /// live read: a placed iPad window (#4399), an offset window, and a landscape window, whose frame
  /// is the portrait screen with width and height swapped.
  /// `fullScreenFrame` runs its probe only once a usable window is found.
  static func fullScreenWindowFrame(windowFrames: [CGRect], fullScreenFrame: @autoclosure () -> CGRect) -> CGRect? {
    guard
      let window = windowFrames.first(where: { !$0.isEmpty }),
      Self.isFullScreenAtOrigin(window, fullScreenFrame: fullScreenFrame())
    else {
      return nil
    }
    return window
  }

  /// The viewport as a declared fact; a read that raises is `.missing(reason: .notProvided)` (#2891).
  /// `readingOrientation` reads the interface orientation in the same hop, for tiers whose frames can
  /// arrive in the device's native space; without it the viewport cannot anchor a rotation.
  func safeSnapshotViewport(app: XCUIApplication, readingOrientation: Bool) throws -> SnapshotViewport {
    let result: Result<SnapshotViewport, Error> = safely("SNAPSHOT_VIEWPORT", .success(.missing(reason: .notProvided))) {
      Result {
        .reported(
          box: try snapshotAppFrame(app: app),
          interfaceOrientation: readingOrientation
            ? capturedInterfaceOrientation(app: app)
            : RunnerInterfaceOrientation.unknown
        )
      }
    }
    return try result.get()
  }

  private func describeSnapshotError(_ error: Error) -> String {
    let localized = error.localizedDescription
    let debug = String(describing: error)
    if localized.isEmpty { return debug }
    if debug == localized { return localized }
    return "\(localized) (\(debug))"
  }

  private func axSnapshotFailure(_ message: String) -> SnapshotCaptureFailure {
    let detail = message.trimmingCharacters(in: .whitespacesAndNewlines)
    let failureMessage: String
    if detail.isEmpty {
      failureMessage = Self.axSnapshotFailureMessage
    } else {
      failureMessage = "\(Self.axSnapshotFailureMessage) \(detail)"
    }
    return SnapshotCaptureFailure(
      code: Self.axSnapshotErrorCode,
      message: failureMessage,
      hint: Self.axSnapshotHint
    )
  }

  private static func isAxIllegalArgument(_ message: String) -> Bool {
    let normalized = message.lowercased()
    return normalized.contains("kaxerrorillegalargument")
      || (normalized.contains("illegal argument") && normalized.contains("snapshot"))
  }

  /// The acquisition edge's AX classification, the sole AX authority above it: the native
  /// acquisition (`captureSnapshotRoot`, `snapshotElementsQuery`) reads the recognized AX
  /// signatures off the native error/exception text exactly once and stamps the failure with
  /// `axSnapshotErrorCode`. Consumers classify code-only, so wording on an unrelated failure can
  /// never select AX recovery, the quality reason, or terminal invalidation (#2972).
  static func isAxSnapshotFailure(_ failure: SnapshotCaptureFailure) -> Bool {
    failure.code == Self.axSnapshotErrorCode
  }

  func evaluateSnapshot(_ snapshot: XCUIElementSnapshot) -> SnapshotEvaluation {
    let label = aggregatedLabel(for: snapshot) ?? ""
    let identifier = snapshot.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
    let valueText = Self.valueText(snapshot.value)
    return SnapshotEvaluation(
      label: label,
      identifier: identifier,
      valueText: valueText,
      placeholder: placeholderText(snapshot.placeholderValue),
      focused: snapshotHasFocus(snapshot),
      selected: snapshotIsSelected(snapshot)
    )
  }

  func makeSnapshotNode(
    snapshot: XCUIElementSnapshot,
    evaluation: SnapshotEvaluation,
    depth: Int,
    index: Int,
    parentIndex: Int?,
    isRemote: Bool = false
  ) -> RawAXNode {
    // Acquisition carries the frame the platform reported; `SnapshotGeometrySpace.normalized` turns
    // it into the app's orientation space and recomputes `hittable` from that one pass (#2661).
    return RawAXNode(
      index: index,
      type: elementTypeName(snapshot.elementType),
      label: evaluation.label.isEmpty ? nil : evaluation.label,
      identifier: evaluation.identifier.isEmpty ? nil : evaluation.identifier,
      value: evaluation.valueText,
      placeholder: evaluation.placeholder,
      rect: SnapshotRect(snapshot.frame),
      enabled: snapshot.isEnabled,
      focused: evaluation.focused ? true : nil,
      selected: evaluation.selected ? true : nil,
      hittable: false,
      depth: depth,
      parentIndex: parentIndex,
      hiddenContentAbove: nil,
      hiddenContentBelow: nil,
      isRemote: isRemote
    )
  }

  func snapshotIsRemote(_ snapshot: XCUIElementSnapshot) -> Bool {
    guard let object = snapshot as? NSObject else { return false }
    return kvcBool(object, forKey: "isRemote") == true
  }

  /// The app's own interface orientation: the fact that names which way the device's native space is
  /// turned from the space the capture publishes. Unreadable or unnamed means no rotation.
  func capturedInterfaceOrientation(app: XCUIApplication) -> Int {
    safely("SNAPSHOT_INTERFACE_ORIENTATION", RunnerInterfaceOrientation.unknown) {
      Int(RunnerSynthesizedGesture.interfaceOrientation(forApplication: app))
    }
  }

  /// An element's value as the node publishes it: the reported text verbatim, and an empty one
  /// reads as no value (#5641).
  static func valueText(_ value: Any?) -> String? {
    guard let value else { return nil }
    let text = String(describing: value)
    return text.isEmpty ? nil : text
  }

  /// Labels and tab identity ignore padding, while published node values retain it.
  private static func nonblankValue(_ value: Any?) -> String? {
    guard let text = valueText(value)?.trimmingCharacters(in: .whitespacesAndNewlines),
      !text.isEmpty else { return nil }
    return text
  }

  /// The placeholder as the node publishes it: XCTest answers `placeholderValue` for a text field
  /// whether or not the field is empty, and an empty string for everything else, which reads as
  /// no placeholder. The private-AX bridge asks the AX server the same attribute.
  func placeholderText(_ placeholderValue: String?) -> String? {
    let text = placeholderValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return text.isEmpty ? nil : text
  }

  /// The element types whose `placeholderValue` the element sweeps read. On a live `XCUIElement`
  /// every attribute is one more lookup inside the sweep's deadline, so only text entry pays for
  /// it; a snapshot-based producer reads the attribute off the snapshot it already holds.
  static let textEntryElementTypes: Set<XCUIElement.ElementType> = [
    .textField, .secureTextField, .searchField, .textView,
  ]

  func elementPlaceholderText(_ element: XCUIElement, type: XCUIElement.ElementType) -> String? {
    guard Self.textEntryElementTypes.contains(type) else { return nil }
    return placeholderText(element.placeholderValue)
  }

  private func snapshotAppFrame(app: XCUIApplication) throws -> CGRect {
#if os(iOS)
    return try onScreenWindowFrame(app: app)
#else
    return app.frame
#endif
  }

  private func aggregatedLabel(for snapshot: XCUIElementSnapshot, depth: Int = 0) -> String? {
    if depth > 4 { return nil }
    let text = snapshot.label.trimmingCharacters(in: .whitespacesAndNewlines)
    if !text.isEmpty { return text }
    // Typed content and scroll indicators do not name a text input.
    if Self.textEntryElementTypes.contains(snapshot.elementType) { return nil }
    if let value = Self.nonblankValue(snapshot.value) { return value }
    for child in snapshot.children {
      if let childLabel = aggregatedLabel(for: child, depth: depth + 1) {
        return childLabel
      }
    }
    return nil
  }

  func appendCollapsedTabFallbackNodes(
    to nodes: inout [RawAXNode],
    containerSnapshot: XCUIElementSnapshot,
    resolveCandidates: () throws -> [CollapsedTabCandidate],
    depth: Int,
    parentIndex: Int
  ) throws {
    let fallbackNodes = try collapsedTabFallbackNodes(
      for: containerSnapshot,
      resolveCandidates: resolveCandidates,
      startingIndex: nodes.count,
      depth: depth,
      parentIndex: parentIndex
    )
    nodes.append(contentsOf: fallbackNodes)
  }

  /// Every descendant of `root` in its captured snapshot, without `root` itself.
  static func snapshotDescendants(of root: XCUIElementSnapshot) -> [XCUIElementSnapshot] {
    var descendants: [XCUIElementSnapshot] = []
    var stack = Array(root.children.reversed())
    while let snapshot = stack.popLast() {
      descendants.append(snapshot)
      stack.append(contentsOf: snapshot.children.reversed())
    }
    return descendants
  }

  /// One live element a collapsed tab container may adopt, as the matching query's predicate read it.
  struct CollapsedTabCandidate {
    let type: XCUIElement.ElementType
    let frame: CGRect
    let label: String
    let identifier: String
    let valueText: String?
    let enabled: Bool
    let focused: Bool
    let selected: Bool
  }

  /// Live controls collapsed tab containers may adopt, queried under the capture's proven-lit roots.
  /// The predicate copies attributes during each query without further round trips. Queries start
  /// only while the remaining slice covers the root read's duration; nil means a query could not start.
  @MainActor
  func collapsedTabCandidates(
    context: SnapshotTraversalContext,
    processingDeadline: Date
  ) throws -> [CollapsedTabCandidate]? {
    let containerFrames = Self.snapshotDescendants(of: context.rootSnapshot)
      .filter(isCollapsedTabContainer)
      .map(\.frame)
    var candidates: [CollapsedTabCandidate] = []
    let predicate = Self.collapsedTabCandidatePredicate(containerFrames: containerFrames) { attributes in
      candidates.append(self.collapsedTabCandidate(attributes))
    }
    func canStartQuery() -> Bool {
      guard Self.xctestQueryCanStart(deadline: processingDeadline, now: Date(), expectedCost: context.rootReadDuration) else {
        NSLog("AGENT_DEVICE_RUNNER_SNAPSHOT_TAB_FALLBACK_QUERY_NOT_STARTED")
        return false
      }
      return true
    }
    guard canStartQuery() else { return nil }
    let queries = try elementQueries(
      root: context.queryRoot,
      matching: .any,
      litDisplayID: context.litPanelSurface?.displayID
    )
    var matches: [XCUIElement] = []
    for query in queries {
      guard canStartQuery() else { return nil }
      matches += snapshotElementsQuery {
        query.matching(predicate).allElementsBoundByIndex
      }.elements
    }
    return matches.isEmpty ? [] : candidates
  }

  private func collapsedTabCandidate(_ attributes: XCUIElementAttributes) -> CollapsedTabCandidate {
    CollapsedTabCandidate(
      type: attributes.elementType,
      frame: attributes.frame,
      label: attributes.label.trimmingCharacters(in: .whitespacesAndNewlines),
      identifier: attributes.identifier.trimmingCharacters(in: .whitespacesAndNewlines),
      valueText: Self.valueText(attributes.value),
      enabled: attributes.isEnabled,
      focused: focusBool(attributes as! NSObject),
      selected: attributes.isSelected
    )
  }

  /// Matches an element some container in `containerFrames` may adopt: it has content
  /// (`hasCollapsedTabContent`) and the type and geometry `isCollapsedTabCandidate` accepts. XCTest
  /// evaluates it against each element's attributes while it resolves the query, and `matched`
  /// receives the attributes of each element it accepts.
  static func collapsedTabCandidatePredicate(
    containerFrames: [CGRect],
    matched: @escaping (XCUIElementAttributes) -> Void
  ) -> NSPredicate {
    NSPredicate { object, _ in
      guard let attributes = object as? XCUIElementAttributes, hasCollapsedTabContent(attributes),
        containerFrames.contains(where: {
          isCollapsedTabCandidate(type: attributes.elementType, frame: attributes.frame, in: $0)
        })
      else {
        return false
      }
      matched(attributes)
      return true
    }
  }

  /// The geometry and type a collapsed tab container's item has: a candidate type, smaller than the
  /// container, and centered inside it.
  static func isCollapsedTabCandidate(
    type: XCUIElement.ElementType,
    frame: CGRect,
    in containerFrame: CGRect
  ) -> Bool {
    guard collapsedTabCandidateTypes.contains(type), !frame.isNull, !frame.isEmpty else {
      return false
    }
    let area = max(CGFloat(1), frame.width * frame.height)
    let containerArea = max(CGFloat(1), containerFrame.width * containerFrame.height)
    return area < containerArea * 0.9 && containerFrame.contains(CGPoint(x: frame.midX, y: frame.midY))
  }

  /// Whether a collapsed tab container's items sit in one row: their vertical midpoints spread no
  /// more than modest jitter or a short two-row wrap allows, which still rejects unrelated controls.
  static func collapsedTabRowFits(midpoints: [Double], containerHeight: Double) -> Bool {
    let rowSpread = (midpoints.max() ?? 0) - (midpoints.min() ?? 0)
    return rowSpread <= max(24.0, containerHeight * 0.6)
  }

  /// Whether an element names something an agent can address: a label, identifier or value that is
  /// not blank. Candidate types carry no placeholder.
  static func hasCollapsedTabContent(_ attributes: XCUIElementAttributes) -> Bool {
    [attributes.label, attributes.identifier]
      .contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
      || nonblankValue(attributes.value) != nil
  }

  private func collapsedTabFallbackNodes(
    for containerSnapshot: XCUIElementSnapshot,
    resolveCandidates: () throws -> [CollapsedTabCandidate],
    startingIndex: Int,
    depth: Int,
    parentIndex: Int
  ) throws -> [RawAXNode] {
    guard isCollapsedTabContainer(containerSnapshot) else { return [] }
    // Candidates are read from live elements, which XCTest reports in the app's own space, and a
    // collapsed tab container sits under the app's own window. `SnapshotGeometrySpace.normalized` keys
    // rotation on ancestry, so these nodes never enter a declared native space and need no special
    // case here; `isCollapsedTabCandidate` compares reported frames to each other.
    let containerFrame = containerSnapshot.frame
    let candidates = try resolveCandidates().compactMap { candidate in
      collapsedTabCandidateNode(
        candidate: candidate,
        containerSnapshot: containerSnapshot,
        containerFrame: containerFrame
      )
    }
    .sorted { left, right in
      if left.rect.x != right.rect.x {
        return left.rect.x < right.rect.x
      }
      return left.rect.y < right.rect.y
    }

    if candidates.count < 2 { return [] }
    let rowMidpoints = candidates.map { $0.rect.y + ($0.rect.height / 2) }
    if !Self.collapsedTabRowFits(midpoints: rowMidpoints, containerHeight: Double(containerFrame.height)) {
      return []
    }

    var seen = Set<String>()
    let uniqueCandidates = candidates.filter { node in
      let key = "\(node.type)-\(node.label ?? "")-\(node.identifier ?? "")-\(Self.nonblankValue(node.value) ?? "")-\(node.rect.x)-\(node.rect.y)-\(node.rect.width)-\(node.rect.height)"
      if seen.contains(key) { return false }
      seen.insert(key)
      return true
    }
    if uniqueCandidates.count < 2 { return [] }

    return uniqueCandidates.enumerated().map { offset, node in
      node.reindexed(index: startingIndex + offset, depth: depth, parentIndex: parentIndex)
    }
  }

  private func collapsedTabCandidateNode(
    candidate: CollapsedTabCandidate,
    containerSnapshot: XCUIElementSnapshot,
    containerFrame: CGRect
  ) -> RawAXNode? {
    if !Self.isCollapsedTabCandidate(type: candidate.type, frame: candidate.frame, in: containerFrame) {
      return nil
    }
    if sameSemanticElement(
      containerSnapshot: containerSnapshot,
      elementType: candidate.type,
      label: candidate.label,
      identifier: candidate.identifier
    ) {
      return nil
    }

    // The containment and area rules above compared reported frames with each other; the node
    // joins the tree carrying the frame the platform reported, and normalization places it.
    return RawAXNode(
      index: 0,
      type: elementTypeName(candidate.type),
      label: candidate.label.isEmpty ? nil : candidate.label,
      identifier: candidate.identifier.isEmpty ? nil : candidate.identifier,
      value: candidate.valueText,
      placeholder: nil,
      rect: SnapshotRect(candidate.frame),
      enabled: candidate.enabled,
      focused: candidate.focused ? true : nil,
      selected: candidate.selected ? true : nil,
      hittable: false,
      depth: 0,
      parentIndex: nil,
      hiddenContentAbove: nil,
      hiddenContentBelow: nil
    )
  }

  /// The walked tree with the input that holds keyboard focus when the AX server left it out: an
  /// accessibility element that wraps the input, such as a React Native `Pressable` around a
  /// `TextInput`, stands in for it as the app's responder, and the input is in neither the tree nor
  /// any query. The input joins as the first child of that element's node with its own type,
  /// identifier, and focus. Nothing changes while a node already holds focus, while the app reports
  /// no such element, or when that element's node is not in the walk or sits at the raw depth bound.
  func graftingAbsorbedResponderInput(
    into nodes: [RawAXNode],
    context: SnapshotTraversalContext,
    hint: CaptureHint
  ) -> [RawAXNode] {
    guard
      !nodes.contains(where: { $0.focused == true }),
      let application = context.queryRoot as? XCUIApplication,
      let absorbed = RunnerAXSnapshotBridge.absorbedResponderInput(for: application),
      let container = absorbed[RunnerAXAbsorbedResponderContainerKey] as? XCUIElementSnapshot,
      let input = absorbed[RunnerAXAbsorbedResponderInputKey] as? XCUIElementSnapshot
    else {
      return nodes
    }
    let containerType = elementTypeName(container.elementType)
    let containerIdentifier = container.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
    let containerRect = SnapshotRect(container.frame)
    guard
      let parent = nodes.last(where: {
        $0.type == containerType && ($0.identifier ?? "") == containerIdentifier && $0.rect == containerRect
      }),
      Self.canDescendAtRawDepth(parent.depth, hint: hint)
    else {
      return nodes
    }
    let child = makeSnapshotNode(
      snapshot: input,
      evaluation: evaluateSnapshot(input),
      depth: parent.depth + 1,
      index: parent.index + 1,
      parentIndex: parent.index
    )
    return Self.insertingFirstChild(child, under: parent.index, into: nodes)
  }

  /// `nodes` with `child` as the first child of the node at `parentIndex`. Every later node moves one
  /// place down with its parent reference, so the array stays in preorder with index = position.
  static func insertingFirstChild(_ child: RawAXNode, under parentIndex: Int, into nodes: [RawAXNode]) -> [RawAXNode] {
    let position = parentIndex + 1
    var inserted = Array(nodes[..<position])
    inserted.append(child.reindexed(index: position, depth: nodes[parentIndex].depth + 1, parentIndex: parentIndex))
    for node in nodes[position...] {
      let parent = node.parentIndex.map { $0 >= position ? $0 + 1 : $0 }
      inserted.append(node.reindexed(index: node.index + 1, depth: node.depth, parentIndex: parent))
    }
    return inserted
  }

  func snapshotHasFocus(_ snapshot: XCUIElementSnapshot) -> Bool {
    return focusBool(snapshot as! NSObject)
  }

  /// `hasKeyboardFocus` alone: whether the snapshot's element is the one a keyboard types into.
  func snapshotHasKeyboardFocus(_ snapshot: XCUIElementSnapshot) -> Bool {
    return keyboardFocus(of: snapshot) == true
  }

  func keyboardFocus(of snapshot: XCUIElementSnapshot) -> Bool? {
    kvcBool(snapshot as! NSObject, forKey: "hasKeyboardFocus")
  }

  /// Either focus is focus. `hasFocus` is the focus engine's answer (tvOS, keyboard navigation);
  /// the field a software keyboard is typing into holds `hasKeyboardFocus` instead, which the
  /// text-entry readiness check already consults. Both an element and its snapshot answer the two
  /// keys through KVC, so one reader serves the XCTest producers (recursive tree, query sweep,
  /// collapsed tabs); a key the object lacks reads as false. The private-AX bridge reads the same
  /// two keys in `dictionaryForSnapshot:`; `ios-focus-witness.json` pins both.
  func focusBool(_ object: NSObject) -> Bool {
    return kvcBool(object, forKey: "hasKeyboardFocus") == true || kvcBool(object, forKey: "hasFocus") == true
  }

  private func kvcBool(_ object: NSObject, forKey key: String) -> Bool? {
    var result: Bool?
    _ = RunnerObjCExceptionCatcher.catchException({
      if let value = object.value(forKey: key) as? Bool {
        result = value
      }
    })
    return result
  }

  private func snapshotIsSelected(_ snapshot: XCUIElementSnapshot) -> Bool {
    return snapshot.isSelected
  }

  /// A wide tab bar or segmented control that XCTest reports without children.
  func isCollapsedTabContainer(_ snapshot: XCUIElementSnapshot) -> Bool {
    if !snapshot.children.isEmpty { return false }
    let frame = snapshot.frame
    if frame.isNull || frame.isEmpty { return false }
    if frame.width < max(CGFloat(160), frame.height * 1.75) { return false }
    switch snapshot.elementType {
    case .tabBar, .segmentedControl:
      return true
    default:
      return false
    }
  }

  private func sameSemanticElement(
    containerSnapshot: XCUIElementSnapshot,
    elementType: XCUIElement.ElementType,
    label: String,
    identifier: String
  ) -> Bool {
    if containerSnapshot.elementType != elementType { return false }
    let containerLabel = containerSnapshot.label.trimmingCharacters(in: .whitespacesAndNewlines)
    let containerIdentifier = containerSnapshot.identifier
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return containerLabel == label && containerIdentifier == identifier
  }

  @MainActor
  func flatInteractiveElements(
    app: XCUIApplication,
    deadline: Date
  ) -> (elements: [XCUIElement], outcome: SnapshotTierOutcome) {
    let queries: [XCUIElementQuery] = [
      app.buttons,
      app.links,
      app.textFields,
      app.secureTextFields,
      app.searchFields,
      app.textViews,
      app.switches,
      app.sliders,
      app.segmentedControls,
      app.cells,
      app.collectionViews,
      app.tables,
      app.scrollViews,
      app.pickers,
      app.steppers,
      app.tabBars,
      app.menuItems,
      app.staticTexts,
      app.images
    ]

    return Self.runFlatInteractiveQueries(queries, deadline: deadline) { query in
      self.snapshotElementsQuery {
        query.allElementsBoundByIndex
      }
    }
  }

  /// Runs sweep queries in order until one reports AX unavailable, or until the next one could not
  /// finish before `deadline` (`xctestQueryCanStart`). A sweep stopped by the deadline reports
  /// `.deadlineExhausted` rather than a truncation flag: what it collected is a partial tree, and
  /// only the caller that owns the tier decides whether that counts as an answer (#2781).
  static func runFlatInteractiveQueries<Query, Element>(
    _ queries: [Query],
    deadline: Date,
    now: () -> Date = { Date() },
    run: (Query) -> (elements: [Element], axUnavailable: Bool)
  ) -> (elements: [Element], outcome: SnapshotTierOutcome) {
    var elements: [Element] = []
    for query in queries {
      if !xctestQueryCanStart(deadline: deadline, now: now()) {
        NSLog("AGENT_DEVICE_RUNNER_SNAPSHOT_FLAT_FALLBACK_DEADLINE")
        return (elements, .deadlineExhausted)
      }
      let result = run(query)
      elements.append(contentsOf: result.elements)
      if result.axUnavailable {
        break
      }
    }
    return (elements, .completed)
  }

  @MainActor
  func snapshotElementsQuery(
    _ fetch: () -> [XCUIElement]
  ) -> (elements: [XCUIElement], axUnavailable: Bool) {
    let (elements, exceptionMessage) = catchingObjCException(fallback: [], fetch)
    guard let exceptionMessage else {
      return (elements, false)
    }
    NSLog("AGENT_DEVICE_RUNNER_SNAPSHOT_QUERY_IGNORED_EXCEPTION=%@", exceptionMessage)
    if Self.isAxIllegalArgument(exceptionMessage) {
      invalidateCachedTarget(reason: "ax_snapshot_query_unavailable")
      return ([], true)
    }
    return ([], false)
  }

  func flatSnapshotNode(
    element: XCUIElement,
    index: Int,
    parentIndex: Int?
  ) -> RawAXNode? {
    var node: RawAXNode?
    let exceptionMessage = RunnerObjCExceptionCatcher.catchException({
      if !element.exists { return }
      // Declared residue: a flat element query has no hierarchy for geometryless semantics to
      // attach to, so frameless elements are dropped at acquisition rather than presented.
      let frame = element.frame
      if frame.isNull || frame.isEmpty { return }
      let label = element.label.trimmingCharacters(in: .whitespacesAndNewlines)
      let identifier = element.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
      let valueText = Self.valueText(element.value)
      let elementType = element.elementType
      let enabled = element.isEnabled

      node = RawAXNode(
        index: index,
        type: elementTypeName(elementType),
        label: label.isEmpty ? nil : label,
        identifier: identifier.isEmpty ? nil : identifier,
        value: valueText,
        placeholder: elementPlaceholderText(element, type: elementType),
        rect: SnapshotRect(frame),
        enabled: enabled,
        focused: elementHasFocus(element) ? true : nil,
        selected: element.isSelected ? true : nil,
        hittable: false,
        depth: 1,
        parentIndex: parentIndex,
        hiddenContentAbove: nil,
        hiddenContentBelow: nil
      )
    })
    if let exceptionMessage {
      NSLog("AGENT_DEVICE_RUNNER_SNAPSHOT_FLAT_IGNORED_EXCEPTION=%@", exceptionMessage)
      return nil
    }
    return node
  }

}
