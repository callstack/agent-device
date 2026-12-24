import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  // MARK: - Blocking System Modal Snapshot

  func blockingSystemAlertSnapshot(options: PresentationOptions, deadline: Date = .distantFuture) throws -> DataPayload? {
    #if os(macOS)
      return nil
    #else
    guard case .resolved(let resolvedModal) = resolveBlockingSystemModal(deadline: deadline) else {
      return nil
    }
    return try snapshotForBlockingSystemModal(resolvedModal, options: options, deadline: deadline)
    #endif
  }

  func snapshotForBlockingSystemModal(
    _ resolvedModal: RunnerAlert,
    options: PresentationOptions = PresentationOptions(interactiveOnly: false, depth: nil, scope: nil, raw: false),
    deadline: Date = .distantFuture
  ) throws -> DataPayload? {
    let modal = resolvedModal.root
    let actions = resolvedModal.actions
    // tvOS answers a modal by moving focus and pressing select, so the action that holds focus is
    // part of the tree an agent reads (#4653). A position-answered host's tree stays focus-free.
    let reportsFocus = systemModalHost?.reportsFocusedAction == true

    let title = preferredSystemModalTitle(modal)
    guard let modalNode = safeMakeSnapshotNode(
      element: modal,
      index: 0,
      type: "Alert",
      labelOverride: title,
      identifierOverride: modal.identifier,
      depth: 0,
      hittableOverride: true
    ) else {
      return nil
    }
    var nodes: [RawAXNode] = [modalNode]

    for action in actions {
      guard let actionNode = safeMakeSnapshotNode(
        element: action,
        index: nodes.count,
        type: elementTypeName(action.elementType),
        depth: 1,
        parentIndex: 0,
        hittableOverride: true,
        focused: Self.blockingSystemModalActionFocused(reportsFocus: reportsFocus, hasFocus: { elementHasFocus(action) })
      ) else {
        continue
      }
      nodes.append(actionNode)
    }

    // Action controls are the interaction contract. Text inputs, informative text, and anything
    // after the controls share one bounded content window, so they must not make a usable modal
    // miss the bounded system-modal probe deadline.
    let contentDeadline = deadline.addingTimeInterval(-0.5)
    // A modal's text inputs are addressable like the app's own fields: while the modal is presented
    // the runner routes text entry to this host, and the tree must name the field a ref or selector
    // resolves to (#5886).
    for type in [XCUIElement.ElementType.textField, .secureTextField, .searchField] {
      guard Date() < contentDeadline else { break }
      for field in modalDescendants(in: modal, matching: type, limit: 4) {
        guard Date() < contentDeadline,
              let fieldNode = safeMakeSnapshotNode(
                element: field,
                index: nodes.count,
                type: elementTypeName(type),
                depth: 1,
                parentIndex: 0
              )
        else {
          continue
        }
        nodes.append(fieldNode)
      }
    }
    for content in informativeElements(in: modal, deadline: contentDeadline) {
      guard Date() < contentDeadline,
            let contentNode = safeMakeSnapshotNode(
              element: content,
              index: nodes.count,
              type: elementTypeName(content.elementType),
              depth: 1,
              parentIndex: 0,
              hittableOverride: false
            )
      else {
        break
      }
      nodes.append(contentNode)
    }

    // The probe resolved a blocking modal over the app, so this payload states its own subject rather
    // than leaving a reader to infer it from a tree that holds only the modal (#3565).
    return try Self.blockingSystemModalPayload(nodes: nodes, options: options)
  }

  /// The payload a resolved blocking system modal publishes: the modal's own tree, and the fact that
  /// the modal is what it describes. The probe is the one capture that states `presented` without
  /// reading a window structure — its tree holds only the modal, so nothing downstream could read the
  /// presentation out of it (#3565). Split from the probe body because that body needs a device.
  static func blockingSystemModalPayload(
    nodes: [RawAXNode],
    options: PresentationOptions = PresentationOptions(interactiveOnly: false, depth: nil, scope: nil, raw: false)
  ) throws -> DataPayload {
    let acquisition = SnapshotAcquisition(
      hint: SnapshotPresentation.captureHint(for: options),
      nodes: nodes,
      truncated: false,
      effectiveDepth: nil,
      viewport: blockingSystemModalViewport(nodes: nodes)
    )
    let result = options.raw
      ? SnapshotPresentation.presentRaw(acquisition, options: options)
      : try SnapshotPresentation.presentRegular(acquisition, options: options, policy: .cursorProjected)
    return DataPayload(
      nodes: result.nodes,
      truncated: false,
      qualityPayload: result.qualityNodes.map { SnapshotQualityPayload(nodes: $0, truncated: false) },
      snapshotQualityNotes: result.qualityNotes.isEmpty ? nil : result.qualityNotes,
      presentedSurface: .presented
    )
  }

  /// The modal capture's viewport: the modal's own frame, the first node the probe builds. The
  /// derived box clips and contains the modal's tree; it carries no orientation, because the modal
  /// names no app surface to rotate with.
  static func blockingSystemModalViewport(nodes: [RawAXNode]) -> SnapshotViewport {
    nodes.first.map { .derived(box: $0.rect.cgRect) } ?? .missing(reason: .notProvided)
  }

  /// The `focused` fact a modal action node carries: the focus the host's tree reports on a host
  /// that drives by focus (tvOS), and nothing on a position-answered host. The focus is read
  /// lazily: a platform that reports no focus reads none.
  static func blockingSystemModalActionFocused(reportsFocus: Bool, hasFocus: () -> Bool) -> Bool? {
    reportsFocus ? hasFocus() : nil
  }

  /// A blocking system modal and the window that hosts it. A foldable's shell has windows on
  /// each panel, and the host app's frame names only one of them, so the modal is placed against
  /// its own window and its activation is routed through that window's display.
  struct HostedSystemModal {
    let root: XCUIElement
    let window: XCUIElement
    /// The window's screen frame, read once for placement and carried so the labeled acquisition
    /// normalizes its reported frame without another window read.
    let screenFrame: CGRect
  }

  /// An alert in any window wins over a sheet. One windows query answers both types, so the
  /// common case, no modal at all, costs one host round trip rather than one per type.
  func firstBlockingSystemModal(
    in host: XCUIApplication,
    deadline: Date = .distantFuture
  ) throws -> HostedSystemModal? {
    let windows = try readModalElements(deadline: deadline) {
      host.windows.containing(Self.blockingSystemModalWindowPredicate).allElementsBoundByIndex
    }
    if windows.isEmpty { return nil }
    if let alert = try firstBlockingSystemModal(in: windows, matching: .alert, deadline: deadline) {
      return alert
    }
    return try firstBlockingSystemModal(in: windows, matching: .sheet, deadline: deadline)
  }

  static let blockingSystemModalWindowPredicate = NSPredicate(
    format: "elementType == %lu OR elementType == %lu",
    XCUIElement.ElementType.alert.rawValue,
    XCUIElement.ElementType.sheet.rawValue
  )

  private func firstBlockingSystemModal(
    in windows: [XCUIElement],
    matching type: XCUIElement.ElementType,
    deadline: Date
  ) throws -> HostedSystemModal? {
    for window in windows {
      let modals = try readModalElements(deadline: deadline) {
        window.descendants(matching: type).allElementsBoundByIndex
      }
      guard !modals.isEmpty else { continue }
      // The placement read is also the frame the labeled acquisition normalizes against, so it is
      // read once per window here rather than per modal, and carried on the resolved modal.
      let windowFrame = try readModalValue(deadline: deadline, { window.frame })
      for modal in modals {
        if try readModalValue(deadline: deadline, { isBlockingSystemModal(modal, inWindowFrame: windowFrame) }) {
          return HostedSystemModal(root: modal, window: window, screenFrame: windowFrame)
        }
      }
    }
    return nil
  }

  enum ModalReadFailure: Error {
    case queryFailed
    case deadlineExceeded
  }

  func readModalValue<T>(deadline: Date, _ fetch: () -> T) throws -> T {
    guard Date() < deadline else { throw ModalReadFailure.deadlineExceeded }
    let (result, exception) = catchingObjCException(fallback: nil as T?) { fetch() }
    guard exception == nil, let result else { throw ModalReadFailure.queryFailed }
    guard Date() < deadline else { throw ModalReadFailure.deadlineExceeded }
    return result
  }

  func readModalElements(deadline: Date, _ fetch: () -> [XCUIElement]) throws -> [XCUIElement] {
    try readModalValue(deadline: deadline) {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
      if let override = modalElementsQueryOverrideForTesting { return override() }
#endif
      return fetch()
    }
  }

  func safeElementsQuery(_ fetch: () -> [XCUIElement]) -> [XCUIElement] {
    safely("MODAL_QUERY", [], fetch)
  }

  private func isBlockingSystemModal(_ element: XCUIElement, inWindowFrame frame: CGRect) -> Bool {
    element.exists && AlertSurface.isPlaced(element.frame, in: frame)
  }

  func readModalActions(in element: XCUIElement, deadline: Date, host: SystemModalHost? = nil) throws -> [XCUIElement] {
    var seen = Set<String>()
    var actions: [XCUIElement] = []
    for type in actionableTypes {
      let scope = try type == .button ? modalButtonScope(in: element, host: host, deadline: deadline) : element
      let descendants = try readModalElements(deadline: deadline) {
        scope.descendants(matching: type).allElementsBoundByIndex
      }
      for candidate in descendants {
        let actionable = try readModalValue(deadline: deadline) {
          if !candidate.exists || !candidate.isHittable { return false }
          let frame = candidate.frame
          if frame.isNull || frame.isEmpty { return false }
          // The query answered by this type, so the candidate's type is the type queried:
          // reading it back is a host round trip for a known fact (#5793).
          let key = Self.modalActionDedupKey(
            elementTypeRawValue: type.rawValue, frame: frame, label: candidate.label
          )
          return seen.insert(key).inserted
        }
        if actionable { actions.append(candidate) }
      }
    }
    return actions
  }

  // PineBoard puts the focus hint with the prompt text in a separate scroll view.
  // Scope the live button query to its sibling so no label or frame has to identify the hint.
  func modalButtonScope(in root: XCUIElement, host: SystemModalHost?, deadline: Date) throws -> XCUIElement {
    guard host == .pineboard else { return root }
    let panes = try readModalElements(deadline: deadline) {
      root.scrollViews.containing(.button, identifier: nil).allElementsBoundByIndex
    }
    guard panes.count == 2 else { return root }
    for (content, answers) in [(panes[0], panes[1]), (panes[1], panes[0])] {
      let hasHint = try readModalValue(deadline: deadline) {
        content.buttons.count == 1 && content.staticTexts.count > 1
          && content.buttons.containing(.staticText, identifier: nil).firstMatch.exists
      }
      if hasHint { return answers }
    }
    return root
  }

  /// The identity a modal action candidate deduplicates on: its element type, its frame, and its
  /// label. A host tree that mirrors one button lists it more than once under one identity, and
  /// the twins collapse (#4653); a same-label button at another frame, or one button under another
  /// element type, keeps its own identity.
  static func modalActionDedupKey(elementTypeRawValue: UInt, frame: CGRect, label: String) -> String {
    "\(elementTypeRawValue)-\(frame.origin.x)-\(frame.origin.y)-\(frame.size.width)-\(frame.size.height)-\(label)"
  }

  private func informativeElements(in element: XCUIElement, deadline: Date) -> [XCUIElement] {
    var seen = Set<String>()
    var contents: [XCUIElement] = []
    for type in readableSystemModalTypes {
      guard Date() < deadline else { break }
      for candidate in modalDescendants(in: element, matching: type, limit: 2) {
        guard Date() < deadline else { return contents }
        guard let key = safeInformativeElementKey(candidate) else { continue }
        if seen.contains(key) { continue }
        seen.insert(key)
        contents.append(candidate)
      }
    }
    return contents
  }

  private var readableSystemModalTypes: [XCUIElement.ElementType] {
    [.staticText, .textView]
  }

  private func modalDescendants(
    in element: XCUIElement,
    matching type: XCUIElement.ElementType,
    limit: Int? = nil
  ) -> [XCUIElement] {
    let elements = safeElementsQuery {
      element.descendants(matching: type).allElementsBoundByIndex
    }
    guard let limit else {
      return elements
    }
    return Array(elements.prefix(limit))
  }

  private func safeInformativeElementKey(_ candidate: XCUIElement) -> String? {
    safely("MODAL_CONTENT") { () -> String? in
      let key = systemModalElementKey(candidate)
      if !candidate.exists { return nil }
      let frame = candidate.frame
      if frame.isNull || frame.isEmpty { return nil }
      let label = candidate.label.trimmingCharacters(in: .whitespacesAndNewlines)
      if label.isEmpty { return nil }
      return key
    }
  }

  private func systemModalElementKey(_ element: XCUIElement) -> String {
    let frame = element.frame
    return "\(element.elementType.rawValue)-\(frame.origin.x)-\(frame.origin.y)-\(frame.size.width)-\(frame.size.height)-\(element.label)-\(element.identifier)"
  }

  func preferredSystemModalTitle(_ element: XCUIElement) -> String {
    let label = element.label
    if !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return label
    }
    let identifier = element.identifier
    if !identifier.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return identifier
    }
    return "System Alert"
  }

  /// One node of a modal's tree, with the element reads wrapped: an element that throws
  /// mid-capture costs its node, not the capture.
  private func safeMakeSnapshotNode(
    element: XCUIElement,
    index: Int,
    type: String,
    labelOverride: String? = nil,
    identifierOverride: String? = nil,
    depth: Int,
    parentIndex: Int? = nil,
    hittableOverride: Bool? = nil,
    focused: Bool? = nil
  ) -> RawAXNode? {
    safely("MODAL_NODE") {
      let label = (labelOverride ?? element.label).trimmingCharacters(in: .whitespacesAndNewlines)
      let identifier = (identifierOverride ?? element.identifier).trimmingCharacters(in: .whitespacesAndNewlines)
      let value = element.value.map { String(describing: $0).trimmingCharacters(in: .whitespacesAndNewlines) }
      return RawAXNode(
        index: index,
        type: type,
        label: label.isEmpty ? nil : label,
        identifier: identifier.isEmpty ? nil : identifier,
        value: value.flatMap { $0.isEmpty ? nil : $0 },
        rect: SnapshotRect(element.frame),
        enabled: element.isEnabled,
        focused: focused,
        selected: nil,
        hittable: hittableOverride ?? element.isHittable,
        depth: depth,
        parentIndex: parentIndex,
        hiddenContentAbove: nil,
        hiddenContentBelow: nil
      )
    }
  }
}
