import XCTest
import AgentDeviceSnapshotPresentation

final class TextInputProbeIssues {
  let thread = Thread.current
  var count = 0
  var held: [XCTIssue] = []
}

enum TextInputProbeFailure: String, Error {
  case recordedIssue = "text_input_probe_recorded_issue"
  case exception = "text_input_probe_exception"
  case emptyTree = "text_input_probe_empty_tree"
}

enum TextInputProbeOutcome {
  case matches([RunnerTests.ResolvedTextEntryInput])
  case absent
  case unavailable(TextInputProbeFailure)
}

extension RunnerTests {
  func textInputCandidatesAt(
    app: XCUIApplication,
    point: CGPoint,
    contentTranslation: TextEntryContentTranslation,
    forFill: Bool = false
  ) throws -> [ResolvedTextEntryInput] {
    let roots = try elementSearchRoots(root: app, litDisplayID: requestLitPanel?.displayID)
    return safely("TEXT_INPUT_AT_POINT", []) {
#if os(iOS) && targetEnvironment(simulator)
      if forFill {
        return roots.flatMap { fillTextInputs(in: $0, point: point, contentTranslation: contentTranslation) }
          .sorted { smallestElementFirst($0.attributes, $1.attributes) }
      }
#endif
      return queryTextInputs(in: roots, point: point, contentTranslation: contentTranslation, shouldStop: { false })
    }
  }

  func coordinateTapTextInputAt(app: XCUIApplication, x: Double, y: Double) throws -> XCUIElement? {
    switch try probeTextInputs(app: app, point: CGPoint(x: x, y: y), contentTranslation: liveContentTranslation(app: app)) {
    case .matches(let inputs):
      return inputs.first?.element
    case .absent:
      return nil
    case .unavailable:
      return nil
    }
  }

  /// What the point's text-input lookup can say before a coordinate gesture is dispatched: the
  /// input it found, with every input the point lies on, no input at the point, or nothing. A lookup
  /// that cannot answer is neither of the first two, and must not be read as one of them.
  enum CoordinateTextInputResolution {
    case input(TextInputAtPoint, candidates: [ResolvedTextEntryInput])
    case absent
    case unavailable
  }

  /// The input `coordinateTapTextInputAt` finds, with the identity it carried then, read inside the
  /// same issue containment, split into what the lookup can name so a refusal can tell an empty
  /// point from a blind one.
  func coordinateTapTextInputIdentityAt(
    app: XCUIApplication,
    x: Double,
    y: Double,
    contentTranslation: TextEntryContentTranslation
  ) throws -> CoordinateTextInputResolution {
    switch try probeTextInputs(app: app, point: CGPoint(x: x, y: y), contentTranslation: contentTranslation) {
    case .matches(let inputs):
      guard let input = inputs.first, let identity = input.identity else { return .unavailable }
      return .input(TextInputAtPoint(element: input.element, identity: identity), candidates: inputs)
    case .absent:
      return .absent
    case .unavailable:
      return .unavailable
    }
  }

  /// `input`'s handle, read again, when it still resolves to the input it named when found, read
  /// inside the same issue containment. A read that cannot answer counts as no.
  func textInputIfStillResolves(
    _ input: TextInputAtPoint,
    contentTranslation: TextEntryContentTranslation
  ) -> ResolvedTextEntryInput? {
    let probed = containingTextInputProbeIssues(fallback: nil as ResolvedTextEntryInput?) { _ in
      ResolvedTextEntryInput(reading: input.element, contentTranslation: contentTranslation).flatMap { $0.identity == input.identity ? $0 : nil }
    }
    guard case .success(let read) = probed else { return nil }
    return read
  }

  /// What `target`'s input reads between a replacement's clear passes, read inside the same issue
  /// containment, with a placeholder read as empty. A read that cannot answer is `.unavailable`;
  /// a lit-panel refusal propagates.
  func clearedFieldRead(app: XCUIApplication, target: TextEntryTarget) throws -> TextValueRead {
    var refusal: Error?
    let probed = containingTextInputProbeIssues(fallback: TextValueRead.unavailable) { _ in
      do {
        return textValueRead(for: try resolveTextEntryInput(app: app, target: target)?.attributes, treatingPlaceholderAsEmpty: true)
      } catch {
        refusal = error
        return .unavailable
      }
    }
    if let refusal { throw refusal }
    guard case .success(let read) = probed else { return .unavailable }
    return read
  }

  func probeTextInputs(app: XCUIApplication, point: CGPoint, contentTranslation: TextEntryContentTranslation) throws -> TextInputProbeOutcome {
    let roots = try elementSearchRoots(root: app, litDisplayID: requestLitPanel?.displayID)
    switch containingTextInputProbeIssues(fallback: TextInputProbeOutcome.unavailable(.emptyTree), { shouldStop in
      var treeReadable = app.descendants(matching: .any).firstMatch.exists
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
      if textInputProbeBlindForTesting { treeReadable = false }
#endif
      guard treeReadable else { return .unavailable(.emptyTree) }
      let inputs = queryTextInputs(in: roots, point: point, contentTranslation: contentTranslation, shouldStop: shouldStop)
      return inputs.isEmpty ? .absent : .matches(inputs)
    }) {
    case .success(let outcome):
      return outcome
    case .failure(let failure):
      return .unavailable(failure)
    }
  }

  /// Runs an optional probe whose XCTest issues are contained instead of recorded: an issue makes
  /// the probe unavailable rather than failing the command and invalidating the runner.
  private func containingTextInputProbeIssues<T>(
    fallback: T,
    _ probe: (_ shouldStop: () -> Bool) -> T
  ) -> Result<T, TextInputProbeFailure> {
    withIssueScope { issues in
      let (value, exception) = catchingObjCException(fallback: fallback) {
        probe({ self.hasTextInputProbeIssues(issues) })
      }
      if hasTextInputProbeIssues(issues) { return .failure(.recordedIssue) }
      if exception != nil { return .failure(.exception) }
      return .success(value)
    }
  }

  /// Runs `body` with its XCTest issues held back instead of recorded, and hands them to the caller,
  /// which records the ones it does not explain.
  func holdingRecordedIssues(_ body: () -> Void) -> (issues: [XCTIssue], exceptionMessage: String?) {
    withIssueScope { issues in
      let (_, exceptionMessage) = catchingObjCException(fallback: ()) { body() }
      suppressedIssueLock.lock()
      defer { suppressedIssueLock.unlock() }
      return (issues.held, exceptionMessage)
    }
  }

  private func withIssueScope<T>(_ body: (TextInputProbeIssues) -> T) -> T {
    precondition(Thread.isMainThread)
    let issues = TextInputProbeIssues()
    suppressedIssueLock.lock()
    let previous = textInputProbeIssues
    textInputProbeIssues = issues
    suppressedIssueLock.unlock()
    defer {
      suppressedIssueLock.lock()
      textInputProbeIssues = previous
      suppressedIssueLock.unlock()
    }
    return body(issues)
  }

  private func hasTextInputProbeIssues(_ scope: TextInputProbeIssues) -> Bool {
    suppressedIssueLock.lock()
    defer { suppressedIssueLock.unlock() }
    return scope.count > 0
  }

  func containTextInputProbeIssue(_ issue: XCTIssue) -> Bool {
    suppressedIssueLock.lock()
    guard let scope = textInputProbeIssues, scope.thread === Thread.current else {
      suppressedIssueLock.unlock()
      return false
    }
    scope.count += 1
    scope.held.append(issue)
    suppressedIssueLock.unlock()
    NSLog("AGENT_DEVICE_RUNNER_RECORDED_ISSUE_HELD issue=%@", issue.compactDescription)
    return true
  }

  private static let textInputTypes: [XCUIElement.ElementType] = [.textField, .secureTextField, .searchField, .textView]

#if os(iOS) && targetEnvironment(simulator)
  /// The inputs of one window at `point`. A window with one input is read through a single listing of
  /// every input type. The first input of any type is also the first of its own type, so the handle
  /// binds to index 0 of the type that read names. A later mixed index can name another input when the
  /// tree changes between reads, so a window with several inputs is listed by type.
  private func fillTextInputs(
    in root: XCUIElement,
    point: CGPoint,
    contentTranslation: TextEntryContentTranslation
  ) -> [ResolvedTextEntryInput] {
    let predicate = NSPredicate(format: "elementType IN %@", Self.textInputTypes.map { NSNumber(value: $0.rawValue) })
    let listed = listTextInputs(root.descendants(matching: .any).matching(predicate))
    guard listed.count == 1 else {
      return listed.isEmpty
        ? [] : queryTextInputs(in: [root], point: point, contentTranslation: contentTranslation, shouldStop: { false })
    }
    guard let read = ResolvedTextEntryInput(readingListed: listed[0], contentTranslation: contentTranslation),
          textInput(read, holds: point) else { return [] }
    return [read.bound(to: root.descendants(matching: read.attributes.elementType).element(boundBy: 0))]
  }
#endif

  private func listTextInputs(_ query: XCUIElementQuery) -> [XCUIElement] {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
    textInputListingsForTesting += 1
#endif
    return query.allElementsBoundByIndex
  }

  /// One listing pass of the lookup, with the screen box each of its candidates carried. A nil box says
  /// nothing about where the element sits, so it refuses nothing.
  struct TextInputListingCandidate {
    let element: XCUIElement
    let box: CGRect?
  }

  /// A listing this long is worth a second pass for its boxes. The pass costs one round trip, about
  /// 110 ms on a screen of 120 text views, where resolving one candidate is a round trip of its own,
  /// about 60 ms. The lookup answers one point, so a listing of four can have three candidates refused
  /// and pays for its pass. A shorter listing is resolved as it is listed, with no extra pass.
  static let textInputPrunedListingCandidates = 4

  /// Records each candidate's screen box and refuses none, so the query carrying it lists what the
  /// plain query lists, in the same order. Recording stops once a listing is taken, so the later reads
  /// that re-run the pass add nothing.
  private final class TextInputBoxRecorder {
    private var recording = true
    private(set) var boxes: [CGRect?] = []

    lazy var predicate = NSPredicate { [weak self] object, _ in
      guard let self, self.recording else { return true }
      self.boxes.append((object as? XCUIElementAttributes)?.frame)
      return true
    }

    func stopRecording() {
      recording = false
    }
  }

  /// `query`'s candidates, each with the box of the pass that listed it, so a box belongs to the
  /// candidate it was read for. A listing worth pruning is listed by the pass that records, and its own
  /// handles are kept: that pass refuses nothing, so a handle answers a later read the way one off the
  /// plain query does, after the user's tap moves the input. The lookup's own candidate check still
  /// decides every match.
  private func textInputListing(of query: XCUIElementQuery) -> [TextInputListingCandidate] {
    let listed = listTextInputs(query)
    guard listed.count >= Self.textInputPrunedListingCandidates else {
      return listed.map { TextInputListingCandidate(element: $0, box: nil) }
    }
    let recorder = TextInputBoxRecorder()
    let recorded = listTextInputs(query.matching(recorder.predicate))
    recorder.stopRecording()
    guard recorded.count == listed.count, recorder.boxes.count == listed.count else {
      return listed.map { TextInputListingCandidate(element: $0, box: nil) }
    }
    return zip(recorded, recorder.boxes).map { TextInputListingCandidate(element: $0, box: $1) }
  }

  /// Whether a listed candidate's box can hold `point`, in the space `contentTranslation` names. A
  /// lookup that cannot read its window's vector refuses nothing, and a candidate with no recorded box
  /// is nobody's guess.
  static func textInputBox(_ box: CGRect?, holds point: CGPoint, contentTranslation: TextEntryContentTranslation) -> Bool {
    guard let box else { return true }
    switch contentTranslation {
    case .unknown:
      return true
    case .none:
      return isCoordinateTextInputCandidate(enabled: true, frame: box, point: point)
    case .known(let offset):
      return isCoordinateTextInputCandidate(enabled: true, frame: box, point: point)
        || isCoordinateTextInputCandidate(
          enabled: true,
          frame: box.offsetBy(dx: offset.width, dy: offset.height),
          point: point
        )
    }
  }

  /// Whether the live read puts `input` at `point`. A read with no screen box compares its own frame.
  private func textInput(_ input: ResolvedTextEntryInput, holds point: CGPoint) -> Bool {
    isCoordinateTextInputCandidate(
      enabled: input.attributes.isEnabled, frame: input.frameOnScreen ?? input.element.frame, point: point
    )
  }

  private func queryTextInputs(
    in roots: [XCUIElement],
    point: CGPoint,
    contentTranslation: TextEntryContentTranslation,
    shouldStop: () -> Bool
  ) -> [ResolvedTextEntryInput] {
    var inputs: [ResolvedTextEntryInput] = []
    for query in queries(matching: Self.textInputTypes, in: roots) {
      if shouldStop() { break }
      let listing = textInputListing(of: query)
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
      if let issue = textInputProbeIssueForTesting {
        textInputProbeIssueForTesting = nil
        record(issue)
      }
#endif
      for candidate in listing {
        if shouldStop() { break }
        guard Self.textInputBox(candidate.box, holds: point, contentTranslation: contentTranslation) else { continue }
        guard let resolved = ResolvedTextEntryInput(readingListed: candidate.element, contentTranslation: contentTranslation) else { continue }
        // A recorded box only refuses candidates, so the live read still decides every match.
        if textInput(resolved, holds: point) {
          inputs.append(resolved)
        }
      }
    }
    guard !shouldStop() else { return [] }
    return inputs.sorted { smallestElementFirst($0.attributes, $1.attributes) }
  }

  /// Whether XCTest reports `input` hittable: on screen, and covered by no other element at its hit
  /// point. A read that records an issue or raises counts as covered.
  func isUncoveredTextInput(_ input: ResolvedTextEntryInput) -> Bool {
    guard case .success(let hittable) = containingTextInputProbeIssues(fallback: false, { _ in input.element.isHittable }) else {
      return false
    }
    return hittable
  }

  /// The command's one content-vector read: the resolved window's screen origin when it is placed off
  /// the screen origin (#3899). A read that cannot answer is `.unknown`, never `.none`.
  func liveContentTranslation(app: XCUIApplication) -> TextEntryContentTranslation {
    let read = containingTextInputProbeIssues(fallback: TextEntryContentTranslation.unknown) { _ in
      guard let window = resolveRunnerWindowElement(app: app)?.frame else { return .unknown }
      return SnapshotContentTranslation.offset(reportedBox: CGRect(origin: .zero, size: window.size), viewportBox: window)
        .map { .known($0) } ?? TextEntryContentTranslation.none
    }
    guard case .success(let translation) = read else { return .unknown }
    return translation
  }

  /// The content vector of the window `context` already resolved for this command, so a text entry
  /// does not query the windows twice. A context without its own resolved window (a sole-screen
  /// frame, an unreadable tree) or one booked on a lit panel proves no window origin, so it reads.
  func liveContentTranslation(app: XCUIApplication, reusing context: SynthesizedCoordinateContext?) -> TextEntryContentTranslation {
    guard let context, context.resolvedWindow != nil, !context.treeUnreadable, requestLitPanel == nil else {
      return liveContentTranslation(app: app)
    }
    let window = context.geometry.windowOnScreen.rect
    return SnapshotContentTranslation.offset(reportedBox: CGRect(origin: .zero, size: window.size), viewportBox: window)
      .map { .known($0) } ?? TextEntryContentTranslation.none
  }
}
