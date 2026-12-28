import XCTest

/// The runner could not confirm keyboard focus on the intended input, so it typed nothing.
struct TextEntryFocusNotConfirmed: Error {}

extension RunnerTests {
  /// Books the tap as the address for the next bare `type`. `element` is a text input the caller
  /// classified BEFORE dispatching, or nil when the tap hit nothing worth typing into; that is the whole
  /// contract, and this function must not re-check it. A tap holds a handle bound to the query that
  /// resolved the element, so asking the handle re-runs that query, and an element that stopped answering
  /// it — a Flutter password field once focus makes its accessibility attributes disagree — makes XCTest
  /// record a failure. That failure ends the runner session for a tap the dispatch had already landed
  /// (#3060), and ADR 0005 already keeps a tap's outcome independent of this bookkeeping.
  @MainActor
  func rememberTextEntryTap(_ element: XCUIElement?) {
    guard let element else {
      clearRememberedTextEntryTap()
      return
    }
    textEntryTapWitness = TextEntryTapWitness(
      element: element,
      bundleId: mainOwned.bundleId,
      processIdentifier: mainOwned.processIdentifier
    )
  }

  func clearRememberedTextEntryTap() {
    textEntryTapWitness = nil
  }

  @MainActor
  private func rememberedTextEntryTarget(contentTranslation: TextEntryContentTranslation) -> TextEntryTarget? {
    guard let witness = textEntryTapWitness else {
      return nil
    }
    // The tap is proof for one immediately-following bare type only. Consume it before checking
    // the element so a failed or interrupted type cannot reuse stale focus evidence.
    clearRememberedTextEntryTap()
    guard witness.matches(
      bundleId: mainOwned.bundleId,
      processIdentifier: mainOwned.processIdentifier
    ) else {
      return nil
    }
    let element = witness.element
    // XCUIElement is query-backed rather than a stable node identity. A same-identifier field
    // introduced by app-side navigation between tap and this immediate type can therefore
    // re-resolve here; keep the witness one-shot and fail closed on every observable identity
    // boundary instead of using frame equality, which would reject legitimate layout changes.
    guard safely("LAST_TAPPED_TEXT_INPUT_EXISTS", false, { element.exists }) else {
      return nil
    }
    // Keep the target scoped to the element that the preceding tap actually selected. Do not
    // attach a refresh point: if that element disappeared, bare type must fail closed rather
    // than rediscovering a different field or dispatching unscoped app.typeText.
    return TextEntryTarget(
      element: element,
      refreshPoint: nil,
      prefersFocusedElement: false,
      contentTranslation: contentTranslation,
      fromTapWitness: true
    )
  }

  func stabilizeTextInputBeforeTyping(
    app: XCUIApplication,
    target: XCUIElement?,
    contentTranslation: TextEntryContentTranslation,
    keyboardVisibleBeforeTap: Bool? = nil
  ) -> TextEntryStabilization {
#if os(tvOS)
    return TextEntryStabilization(element: target, evidence: .focusEngine, polls: 0)
#else
    let keyboardVisibleAtEntry = keyboardVisibleBeforeTap ?? isKeyboardVisible(app: app)
    let deadline = Date().addingTimeInterval(TextEntryTiming.focusTimeout)
    var polls = 0
    while Date() < deadline {
      polls += 1
      if let focused = focusedTextInput(app: app) {
        return TextEntryStabilization(element: focused, evidence: .focusedInput, polls: polls)
      }
#if os(iOS)
      // The tapped input's own read comes before the keyboard. While a software keyboard is
      // presented, the keyboard query blocks and then finds none. An input that reports keyboard
      // focus is stronger evidence than the keyboard's arrival, which shows only that some input
      // took focus.
      let read = target.flatMap { ResolvedTextEntryInput(reading: $0, contentTranslation: contentTranslation) }
      if let read, let snapshot = read.snapshot, snapshotHasKeyboardFocus(snapshot) {
        return TextEntryStabilization(element: read.element, evidence: .inputReportsKeyboardFocus(read), polls: polls)
      }
#endif
      // focusedTextInput is intentionally nil on iOS; the keyboard transitioning to visible after
      // our tap is also a focus-moved signal. Don't fast-path when it was already up.
      if keyboardBecameVisible(app: app, wasVisibleAtEntry: keyboardVisibleAtEntry) {
        return TextEntryStabilization(element: target, evidence: .keyboardAppeared, polls: polls)
      }
#if os(iOS)
      // The read came before the keyboard query, so it is not handed on as the post-focus read.
      if let read, keyboardFocusConfirmed(app: app, read: read) {
        return TextEntryStabilization(element: target, evidence: .focusQueryMatchesInput, polls: polls)
      }
#endif
      sleepFor(TextEntryTiming.pollInterval)
    }
    return TextEntryStabilization(element: target, evidence: nil, polls: polls)
#endif
  }

  @MainActor
  func focusTextInputForTextEntry(
    app: XCUIApplication,
    x: Double?,
    y: Double?,
    reusingFocusedInput: Bool = false,
    tapContext: SynthesizedCoordinateContext? = nil,
    onSoftwareKeyboard: () -> Void = {}
  ) throws -> TextEntryTarget {
    let contentTranslation = liveContentTranslation(app: app, reusing: tapContext)
    guard let x, let y else {
      let softwareKeyboardVisible = isKeyboardVisible(app: app)
      if !softwareKeyboardVisible, let rememberedTarget = rememberedTextEntryTarget(contentTranslation: contentTranslation) {
        return rememberedTarget
      }
      // Bare `type` targets the current first responder. On iOS we intentionally do not let the
      // app-wide `hasKeyboardFocus` query pick it, but an already-visible software keyboard is
      // sufficient evidence that app.typeText has a receiver; waiting the full readiness timeout
      // cannot prove a stronger target because there is no selector/coordinate focus move to validate.
      if softwareKeyboardVisible {
        onSoftwareKeyboard()
        return TextEntryTarget(
          element: focusedTextInput(app: app),
          refreshPoint: nil,
          prefersFocusedElement: true,
          contentTranslation: contentTranslation
        )
      }
      let focused = try waitForTextEntryReadiness(
        app: app,
        target: TextEntryTarget(
          element: focusedTextInput(app: app),
          refreshPoint: nil,
          prefersFocusedElement: true,
          contentTranslation: contentTranslation
        )
      )
      return TextEntryTarget(element: focused, refreshPoint: nil, prefersFocusedElement: true, contentTranslation: contentTranslation)
    }

    let candidates = try textInputCandidatesAt(
      app: app, point: CGPoint(x: x, y: y), contentTranslation: contentTranslation, forFill: reusingFocusedInput
    )
    let input = candidates.first
    let requestedPoint = CGPoint(x: x, y: y)
#if os(iOS)
    // Focus the inputs already hold is not reused here: only a tap at the caller's point shows which
    // of them that point reaches.
    if candidates.count > 1 {
      _ = try tapAt(app: app, x: x, y: y, context: tapContext)
      let reached = try textInputTheTapReached(candidates: candidates, contentTranslation: contentTranslation)
      return TextEntryTarget(
        element: reached.read.element,
        refreshPoint: textEntryRefreshPoint(frame: reached.read.frameOnScreen, fallbackTo: requestedPoint),
        prefersFocusedElement: false,
        contentTranslation: contentTranslation,
        boundIdentity: reached.input.identity,
        postFocusRead: reached.read
      )
    }
    if reusingFocusedInput, let input, let identity = input.identity, identity.isDistinguishable,
       let snapshot = input.snapshot, let heldFocus = keyboardFocus(of: snapshot) {
      if heldFocus {
        NSLog("%@current-input-reports-keyboard-focus polls=0", TextEntryFocusEvidence.logMarker)
        return TextEntryTarget(
          element: input.element,
          refreshPoint: textEntryRefreshPoint(frame: input.frameOnScreen, fallbackTo: requestedPoint),
          prefersFocusedElement: false,
          contentTranslation: contentTranslation,
          clearPreparation: .alreadyFocused,
          boundIdentity: identity,
          postFocusRead: input
        )
      }
#if targetEnvironment(simulator)
      if let tapContext, tapContext.resolvedWindow != nil, case .text = textValueRead(for: snapshot),
         let frame = input.frameOnScreen, frame.contains(requestedPoint) {
        let read = try focusSimulatorFill(
          app: app, input: TextInputAtPoint(element: input.element, identity: identity),
          frame: frame, context: tapContext, contentTranslation: contentTranslation
        )
        return focusedTextEntryTarget(
          read.element, read: read, requestedPoint: requestedPoint, contentTranslation: contentTranslation,
          boundIdentity: identity
        )
      }
#endif
    }
#endif
    let keyboardVisibleBeforeTap = isKeyboardVisible(app: app)
    if keyboardVisibleBeforeTap { onSoftwareKeyboard() }
    let target = input?.element
    // `tapAt` takes a screen point: with no screen box, tap the caller's own point (#3899, #3060).
    let tapPoint = input?.frameOnScreen.flatMap { $0.isEmpty ? nil : CGPoint(x: $0.midX, y: $0.midY) } ?? requestedPoint
    _ = try tapAt(app: app, x: tapPoint.x, y: tapPoint.y, context: tapContext)
    // A visible keyboard is not enough evidence for app.typeText, because focus may still
    // belong to a previous field. With a concrete target we type through XCUIElement.typeText,
    // so after tapping it the iOS readiness timeout cannot prove anything stronger.
    if keyboardVisibleBeforeTap, let target {
      return focusedTextEntryTarget(target, requestedPoint: requestedPoint, contentTranslation: contentTranslation)
    }
    let stabilized = stabilizeTextInputBeforeTyping(
      app: app,
      target: target,
      contentTranslation: contentTranslation,
      keyboardVisibleBeforeTap: keyboardVisibleBeforeTap
    )
    NSLog(
      "%@%@ polls=%d",
      TextEntryFocusEvidence.logMarker,
      stabilized.evidence?.name ?? "none",
      stabilized.polls
    )
    if case .keyboardAppeared = stabilized.evidence { onSoftwareKeyboard() }
    if case .inputReportsKeyboardFocus(let read) = stabilized.evidence {
      return focusedTextEntryTarget(read.element, read: read, requestedPoint: requestedPoint, contentTranslation: contentTranslation)
    }
    let readyTarget = TextEntryTarget(
      element: stabilized.element ?? target,
      refreshPoint: requestedPoint,
      prefersFocusedElement: false,
      contentTranslation: contentTranslation
    )
    let element = stabilized.focusConfirmed
      ? readyTarget.element
      : (try waitForTextEntryReadiness(app: app, target: readyTarget) ?? readyTarget.element)
    return focusedTextEntryTarget(element, requestedPoint: requestedPoint, contentTranslation: contentTranslation)
  }

#if os(iOS) && targetEnvironment(simulator)
  @MainActor
  private func focusSimulatorFill(
    app: XCUIApplication,
    input: TextInputAtPoint,
    frame: CGRect,
    context: SynthesizedCoordinateContext,
    contentTranslation: TextEntryContentTranslation
  ) throws -> ResolvedTextEntryInput {
    guard !hasAbandonedMainThreadWork() else { throw TextEntryFocusNotConfirmed() }
    let tapDeadline = Date().addingTimeInterval(TextEntryTiming.readinessTimeout)
    let outcome = try synthesizedTapAt(app: app, x: frame.midX, y: frame.midY, context: context, deadline: tapDeadline)
    guard let outcome else { throw TextEntryFocusNotConfirmed() }
    if let refusal = outcome.refusalText {
      throw RunnerUnsupportedOperationRefusal(kind: .coordinate, message: refusal.message, hint: refusal.hint)
    }
    // The field can take focus only once the contact is down, so the confirmation window opens after
    // the contact returns, as it does in `textInputTheTapReached`. A read that started inside the
    // window and shows focus confirms it, even when it returns after the window closes.
    let deadline = Date().addingTimeInterval(TextEntryTiming.readinessTimeout)
    var polls = 0
    repeat {
      guard !hasAbandonedMainThreadWork() else { break }
      polls += 1
      if let read = textInputIfStillResolves(input, contentTranslation: contentTranslation),
         let snapshot = read.snapshot, snapshotHasKeyboardFocus(snapshot) {
        guard !hasAbandonedMainThreadWork() else { break }
        NSLog("%@%@ polls=%d", TextEntryFocusEvidence.logMarker, TextEntryFocusEvidence.inputReportsKeyboardFocusName, polls)
        return read
      }
      sleepFor(TextEntryTiming.pollInterval)
    } while Date() < deadline
    NSLog("%@none polls=%d", TextEntryFocusEvidence.logMarker, polls)
    throw TextEntryFocusNotConfirmed()
  }
#endif

#if os(iOS)
  /// The one of `candidates`, the inputs found under the caller's point before a tap there, that the
  /// tap reached, read again through its own handle with its identity unchanged. A sheet or popover
  /// leaves the inputs it covers in the tree, and neither size nor `isHittable`, which tests an
  /// input's own hit point, names the input on top at the caller's point. An input that takes
  /// keyboard focus after the tap is the one it reached, even when that focus lands some polls
  /// later. An input that already held focus keeps it whatever the tap hit, so it counts only when no
  /// candidate took focus by the deadline, and only as the one candidate uncovered then. Without
  /// either, this throws before any clear or typing is dispatched.
  func textInputTheTapReached(
    candidates: [ResolvedTextEntryInput],
    contentTranslation: TextEntryContentTranslation
  ) throws -> (input: TextInputAtPoint, read: ResolvedTextEntryInput) {
    let heldFocusBeforeTap = candidates.map { candidate in
      candidate.snapshot.map { snapshotHasKeyboardFocus($0) } == true
    }
    var stillHeld: (index: Int, input: TextInputAtPoint, read: ResolvedTextEntryInput)?
    let deadline = Date().addingTimeInterval(TextEntryTiming.readinessTimeout)
    var polls = 0
    repeat {
      polls += 1
      stillHeld = nil
      for (index, candidate) in candidates.enumerated() {
        guard let identity = candidate.identity else { continue }
        let input = TextInputAtPoint(element: candidate.element, identity: identity)
        guard let read = textInputIfStillResolves(input, contentTranslation: contentTranslation),
              let snapshot = read.snapshot, snapshotHasKeyboardFocus(snapshot) else { continue }
        guard !heldFocusBeforeTap[index] else {
          stillHeld = (index, input, read)
          continue
        }
        NSLog("%@%@ polls=%d overlapping=1", TextEntryFocusEvidence.logMarker, TextEntryFocusEvidence.inputReportsKeyboardFocusName, polls)
        return (input, read)
      }
      sleepFor(TextEntryTiming.pollInterval)
    } while Date() < deadline
    if let stillHeld {
      let uncovered = candidates.map { isUncoveredTextInput($0) }
      if uncovered[stillHeld.index], uncovered.filter({ $0 }).count == 1 {
        NSLog("%@%@ polls=%d overlapping=1 held=1", TextEntryFocusEvidence.logMarker, TextEntryFocusEvidence.inputReportsKeyboardFocusName, polls)
        return (stillHeld.input, stillHeld.read)
      }
    }
    NSLog("%@none polls=%d overlapping=1", TextEntryFocusEvidence.logMarker, polls)
    throw TextEntryFocusNotConfirmed()
  }
#endif

  /// Waits for the reader's input to take keyboard focus, before the first key. XCTest sends keys to an
  /// element only while it or a descendant has focus; without it, XCTest waits for seconds and then
  /// records a failure, which ends the runner session. An input that was never read, or
  /// cannot be read at the deadline, is not refused: it can stop answering once it has focus (#3060).
  func requireKeyboardFocus(_ reader: inout TextEntryReader) throws {
#if os(iOS)
    let deadline = Date().addingTimeInterval(TextEntryTiming.readinessTimeout)
    var sawNoFocus = false
    while true {
      let timedOut = Date() >= deadline
      if let snapshot = try reader.input()?.snapshot {
        if holdsKeyboardFocus(snapshot) { return }
        sawNoFocus = true
      } else if !sawNoFocus || timedOut {
        return
      }
      guard !timedOut else {
        NSLog("%@none before-first-key=1", TextEntryFocusEvidence.logMarker)
        throw TextEntryFocusNotConfirmed()
      }
      reader.dispatch { sleepFor(TextEntryTiming.pollInterval) }
    }
#endif
  }

  /// A snapshot that does not answer the focus key counts as focused.
  func holdsKeyboardFocus(_ snapshot: XCUIElementSnapshot) -> Bool {
    keyboardFocus(of: snapshot) != false || snapshot.children.contains { holdsKeyboardFocus($0) }
  }

  /// The target the focus step hands to text entry, with the read its refresh point came from.
  private func focusedTextEntryTarget(
    _ element: XCUIElement?,
    requestedPoint: CGPoint,
    contentTranslation: TextEntryContentTranslation
  ) -> TextEntryTarget {
    guard let element else {
      return TextEntryTarget(element: nil, refreshPoint: requestedPoint, prefersFocusedElement: false, contentTranslation: contentTranslation)
    }
    let read = ResolvedTextEntryInput(reading: element, contentTranslation: contentTranslation)
    return focusedTextEntryTarget(element, read: read, requestedPoint: requestedPoint, contentTranslation: contentTranslation)
  }

  /// `read` is `element` read after the focus tap, or nil when the read found no element.
  private func focusedTextEntryTarget(
    _ element: XCUIElement,
    read: ResolvedTextEntryInput?,
    requestedPoint: CGPoint,
    contentTranslation: TextEntryContentTranslation,
    boundIdentity: TextEntryInputIdentity? = nil
  ) -> TextEntryTarget {
    let clearPreparation: ClearPreparation
#if os(iOS) && targetEnvironment(simulator)
    // The tap still establishes focus for unnamed fields. Select All needs
    // focus, but does not depend on the caret position or the pre-keyboard frame.
    if let snapshot = read?.snapshot, snapshotHasKeyboardFocus(snapshot),
       textValueForClear(snapshot) != .unreadable {
      clearPreparation = .recheckFocus
    } else {
      clearPreparation = .positionCaret
    }
#else
    clearPreparation = .positionCaret
#endif
    return TextEntryTarget(
      element: element,
      refreshPoint: textEntryRefreshPoint(frame: read?.frameOnScreen, fallbackTo: requestedPoint),
      prefersFocusedElement: false,
      contentTranslation: contentTranslation,
      clearPreparation: clearPreparation,
      boundIdentity: boundIdentity,
      postFocusRead: read?.snapshot == nil ? nil : read
    )
  }

  /// The field's current center for a refresh point that survives a focus move, or `requestedPoint`
  /// when the field reads with an empty frame. Read through a snapshot, not
  /// `element.frame`: this runs after the focus tap, and a field that stopped answering its
  /// resolving query on focus (#3060) turns that read into a recorded failure which ends the runner
  /// session for a focus the dispatch had already landed. When the read could not answer at all,
  /// the target gets NO refresh point rather than the pre-focus one: this route's first resolve is
  /// not yet bound to an identity, and a field that went unqueryable on focus may have moved the
  /// layout so the old point names a different input, so fail closed with a typed reason instead of
  /// typing into that other field.
  private func textEntryRefreshPoint(
    frame: CGRect?,
    fallbackTo requestedPoint: CGPoint
  ) -> CGPoint? {
    guard let frame else {
      return nil
    }
    guard !frame.isEmpty else {
      return requestedPoint
    }
    return CGPoint(x: frame.midX, y: frame.midY)
  }
}
