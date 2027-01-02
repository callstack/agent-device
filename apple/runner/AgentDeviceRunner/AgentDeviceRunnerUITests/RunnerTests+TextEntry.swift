import XCTest

// Text entry & keyboard-readiness for the runner: the focus -> type -> verify -> repair
// pipeline, readiness polling, and field clearing. Behavior-preserving extraction from
// RunnerTests+Interaction.swift (no logic changes) to keep that file navigable.
extension RunnerTests {
  enum TextEntryFailure {
    case notFocused
    case focusTapMissed
    case synthesisUnavailable
    case commitNotObserved
    case emptyAppendReadBack
    case clearNotObserved
    case synthesisBudgetExceeded

    /// Only this property selects the wire code. An empty append read-back shares the
    /// unconfirmed commit code, and a missed focus tap the unfocused one, with different recovery advice.
    var wireCode: String {
      switch self {
      case .notFocused, .focusTapMissed:
        return RunnerPassThroughErrorCode.textInputNotFocused
      case .synthesisUnavailable:
        return RunnerPassThroughErrorCode.textInputSynthesisUnavailable
      case .commitNotObserved, .emptyAppendReadBack:
        return RunnerPassThroughErrorCode.textInputCommitNotObserved
      case .clearNotObserved:
        return RunnerPassThroughErrorCode.textInputClearNotObserved
      case .synthesisBudgetExceeded:
        return RunnerPassThroughErrorCode.textInputSynthesisBudgetExceeded
      }
    }

    var message: String {
      switch self {
      case .notFocused:
        return "No focused text input was available for typing."
      case .focusTapMissed:
        return "The tap did not focus the text input, so nothing was typed."
      case .synthesisUnavailable:
        return "Reliable text synthesis is unavailable while the software keyboard is hidden."
      case .commitNotObserved:
        return "The runner could not confirm the typed text reached the field."
      case .emptyAppendReadBack:
        return "The field read back empty after typing. The result is unconfirmed."
      case .clearNotObserved:
        return "The runner could not clear the field before typing, so it typed nothing."
      case .synthesisBudgetExceeded:
        return "The text is longer than one runner command can type at this pace."
      }
    }

    var hint: String {
      switch self {
      case .notFocused:
        return "Focus a visible text input, then retry type or fill. If the input is not exposed by accessibility, use a coordinate focus command before typing."
      case .focusTapMissed:
        return "The input may have moved, be covered, or not accept text. Run snapshot -i, then retry fill. If the input shows a keyboard but does not report focus, press it, then use type."
      case .synthesisUnavailable:
        return "Show the software keyboard, then retry type."
      case .commitNotObserved:
        return "The field may hold none, part, or all of the text. Run snapshot -i and inspect the field: if it already matches, continue; otherwise retry fill with the full text quoted and --delay-ms \(TextEntryTiming.recoveryDelayMilliseconds). Do not use type, which appends to whatever committed."
      case .emptyAppendReadBack:
        return "Inspect the resulting screen before entering more text."
      case .clearNotObserved:
        return "The field may still hold some or all of its old text. Run snapshot -i and inspect the field, then retry fill. Do not use type, which appends to whatever the field holds."
      case .synthesisBudgetExceeded:
        let recoveryDelay = TextEntryTiming.recoveryDelayMilliseconds
        let recoveryBudget = SynthesizedDeliveryBudget.maxTextLength(
          delaySeconds: Double(recoveryDelay) / 1000
        )
        // Kept inside the 400-character diagnostic bound the host applies to every error string
        // (`REDACTED_STRING_MAX_LENGTH` in packages/kernel/src/redaction.ts): a hint truncated at
        // that boundary looks actionable and is not, which is the failure the iOS open-command hint
        // already refuses to produce.
        return "Fill at most \(SynthesizedDeliveryBudget.maxTextLength(delaySeconds: 0)) characters per command without --delay-ms and append the rest with separate type commands. --delay-ms lowers the limit: each character then gets its own synthesize call and each gap pays the delay, so \(recoveryDelay) ms fits \(recoveryBudget). This route is chosen when the accessibility channel is already degraded, so a longer timeout does not help."
      }
    }
  }

  enum TextTypingRepairMode {
    case none
    case append
    case replacement
  }

  enum TextEntryTiming {
    static let focusTimeout: TimeInterval = 0.4
    static let readinessTimeout: TimeInterval = 2.0
    static let hardwareKeyboardFallbackTimeout: TimeInterval = 0.35
    static let pollInterval: TimeInterval = 0.02
    /// How long a read after a HID Delete waits for the field to change. The app handled HID keys
    /// 40–70 ms after dispatch on an iPhone 17 simulator (iOS 27.0); a field that refuses the edit
    /// spends the whole window.
    static let hidClearObservationWindow: TimeInterval = 0.25
    static let warmupValueTimeout: TimeInterval = 0.4
    static let verificationStabilityWindow: TimeInterval = 0.2
    /// Initial replacement observation budget; a late first read gets one stability window.
    static let replacementSettleCeiling: TimeInterval = 1.0
    /// How long the commit wait tolerates seeing NO further progress toward the expected value.
    /// Numerically the flat deadline this replaced, so a pipeline that delivers nothing is
    /// condemned at exactly the same instant it always was (see `SynthesizedCommitDeadline`).
    static let synthesizedCommitStallTimeout: TimeInterval = 3.0
    /// The commit wait's absolute bound, however long characters keep arriving. Synthesized
    /// delivery happens before this wait starts and is bounded by `synthesizedDeliveryCeiling`.
    static let synthesizedCommitCeiling: TimeInterval = 10.0
    /// What a synthesized replacement spends before its first character: focusing the field took
    /// 374–500 ms through the daemon on an iPhone 17 Pro simulator, and finding the input under the
    /// point before that tap took up to 2.0 s more on a React Native bottom sheet (iPhone 17 Pro
    /// Max, iOS 26.5).
    static let synthesizedReplacementFocusAllowance: TimeInterval = 4.0
    /// What one read of the field between a replacement's clear passes is charged. On a penalized
    /// channel, a clear pass on a React Native bottom-sheet field took 1.18–1.26 s over 22 passes
    /// (iPhone 17 Pro Max, iOS 26.5); less the pass's charged synthesize calls and delete key, the
    /// read took 0.80–0.88 s. A login field read in 0.26–0.40 s.
    static let synthesizedClearReadAllowance: TimeInterval = 0.9
    /// How long a synthesized burst may spend posting its characters: what the command's
    /// main-thread watchdog leaves after focus and the longest commit wait. The private synthesize
    /// call delivers as it returns, so text that does not fit is refused before the first character
    /// is posted; otherwise the watchdog abandons the command with the runner still typing.
    static let synthesizedDeliveryCeiling: TimeInterval = RunnerTests.mainThreadExecutionTimeout
      - synthesizedReplacementFocusAllowance
      - synthesizedCommitCeiling
    /// XCTest's `typingSpeed:` argument: characters per second a synthesized text-input record is
    /// typed at. At 60 the 11 characters of a `fill` arrived at a fixture field across 131 ms
    /// (~13 ms per gap), which is faster than an app that owns its field's value and re-applies it
    /// after the edit (a controlled React Native `TextInput`, an async validator) can acknowledge:
    /// such a write lands between two characters of the burst and erases what was typed while it was
    /// in flight, leaving a value that is stable short of the request. 12 characters/second spaces
    /// them ~83 ms apart on average, which reduces that loss but does not remove it: XCTest does not
    /// space the characters evenly, and two of them can reach the app a few milliseconds apart.
    /// Against a fixture app that acknowledges each edit within 40 ms, 60 characters/second left 1
    /// of 11 characters in 20 of 20 bursts, and this pace left 10 or 11. The command refuses a
    /// field left short; back-pressure from the field (#2906) is what would prevent it. This is the
    /// one pace declaration: it is passed to the bridge that types, and the delivery budget below
    /// charges it, so the pace the app sees and the pace the command is refused at cannot drift. It
    /// is a `UInt` because that is the bridge's argument type, so no call site converts it.
    static let synthesizedCharactersPerSecond: UInt = 12
    /// Seconds two characters of one synthesized burst are typed apart.
    static let synthesizedCharacterInterval: TimeInterval = 1.0 / Double(synthesizedCharactersPerSecond)
    /// What one private synthesize call costs beyond typing its characters, which a `--delay-ms`
    /// plan pays once per character. One-character calls at the shipped pace took 222 ms on average
    /// on an iPhone 17 Pro simulator (212–617 ms over 235 calls), 83 ms of it the character.
    static let synthesizeCallOverhead: TimeInterval = 0.15
    /// The spacing the `TEXT_INPUT_COMMIT_NOT_OBSERVED` recovery tells the caller to retry with.
    static let recoveryDelayMilliseconds = 80
    static let synthesizedCommitPollInterval: TimeInterval = 0.2
  }

  struct TextEntryResult {
    let verified: Bool?
    let repaired: Bool
    let expectedText: String?
    let observedText: String?
    /// The placeholder string the field still showed when `observedText` read as empty.
    var placeholderText: String? = nil
    var textEntryRoute: String? = nil
    var failure: TextEntryFailure? = nil
    var unconfirmed: TextEntryUnconfirmedEvidence? = nil
  }

  /// The input a text entry command bound to. XCUIElement exposes no per-instance id, and a query
  /// bound by index or point re-resolves to whatever input occupies that slot now, so element type
  /// plus identifier is the identity. It is unique only when the identifier is non-empty. Unlike
  /// `TextEntryElementIdentity` it leaves out the frame: it must hold across every post of a fill,
  /// while the field can still be moving with the keyboard.
  struct TextEntryInputIdentity: Equatable {
    let elementType: XCUIElement.ElementType
    let identifier: String

    var isDistinguishable: Bool { !identifier.isEmpty }
  }

  /// A text input found under a point, and the identity it carried when found. The element is an
  /// index-bound query handle: an input inserted or reordered ahead of it later re-binds the handle
  /// to that input, and the identity is what notices.
  struct TextInputAtPoint {
    let element: XCUIElement
    let identity: TextEntryInputIdentity
  }

  /// The vector from a snapshot frame to the screen (#3899, ADR 0004), read once per command by
  /// `liveContentTranslation` and never defaulted: a vector nobody read must not pass for full screen.
  enum TextEntryContentTranslation {
    case known(CGSize)
    /// The window's box sits at the screen origin, so a snapshot frame is already a screen frame.
    case none
    /// The window read could not answer, so no snapshot frame names a screen box.
    case unknown
  }

  enum ClearPreparation {
    case positionCaret
    case alreadyFocused
    case recheckFocus
  }

  struct ClearInput {
    enum Value: Equatable {
      case unreadable
      case empty
      /// The field's snapshot reports its placeholder string: its text is the same string, or it is a
      /// web or custom field that reports its placeholder while empty.
      case placeholder
      case text(String)
    }

    let input: ResolvedTextEntryInput
    let value: Value
  }

  struct TextEntryTarget {
    enum Origin {
      case commandPoint, focusedInput, tapWitness
      /// Set only by `notificationReply()`: only `element` itself, still focused, can answer for it.
      case notificationReply
    }

    let element: XCUIElement?
    let refreshPoint: CGPoint?
    let origin: Origin
    let contentTranslation: TextEntryContentTranslation
    /// Only position the caret before Select All when focus has not been confirmed.
    let clearPreparation: ClearPreparation
    /// The input the first resolved element was. Once bound, resolution refuses any other input.
    let boundIdentity: TextEntryInputIdentity?
    /// The text input that sat under `refreshPoint` before the focus tap, which binds the target to
    /// its identity. Focusing a field can move the layout (keyboard avoidance, a bottom sheet
    /// extending above the keyboard), after which the point hits a different field or none, so once
    /// this is set the point no longer names the field. It identifies the field for reads and
    /// clears, never for routing.
    let inputAtRefreshPoint: TextInputAtPoint?
    /// `element` as the focus step read it after its last dispatch: a `TextEntryReader` hands it
    /// out as its first read. A target moved to another read has none.
    let postFocusRead: ResolvedTextEntryInput?

    init(
      element: XCUIElement?,
      refreshPoint: CGPoint?,
      origin: Origin = .commandPoint,
      contentTranslation: TextEntryContentTranslation,
      clearPreparation: ClearPreparation = .positionCaret,
      boundIdentity: TextEntryInputIdentity? = nil,
      inputAtRefreshPoint: TextInputAtPoint? = nil,
      postFocusRead: ResolvedTextEntryInput? = nil
    ) {
      self.element = element
      self.refreshPoint = refreshPoint
      self.origin = origin
      self.contentTranslation = contentTranslation
      self.clearPreparation = clearPreparation
      self.boundIdentity = boundIdentity ?? inputAtRefreshPoint?.identity
      self.inputAtRefreshPoint = inputAtRefreshPoint
      self.postFocusRead = postFocusRead
    }

    /// The target moved to the input a resolution read: its element, a refresh point at its center,
    /// and its identity while the target is unbound.
    func withResolvedInput(_ input: ResolvedTextEntryInput?) -> TextEntryTarget {
      guard let input else {
        return self
      }
      let frame = input.frameOnScreen ?? .zero
      return TextEntryTarget(
        element: input.element,
        refreshPoint: frame.isEmpty ? refreshPoint : CGPoint(x: frame.midX, y: frame.midY),
        origin: origin,
        contentTranslation: contentTranslation,
        clearPreparation: clearPreparation,
        boundIdentity: boundIdentity ?? input.identity,
        inputAtRefreshPoint: inputAtRefreshPoint
      )
    }
  }

  /// A text input element read through one snapshot. Later reads take the input's attributes from
  /// the snapshot: each attribute read from the live element runs its query again, and each query
  /// snapshots the whole application, about 90 ms on Bluesky's React Native Search screen (iPhone 17
  /// Pro, iOS 27.0). Where a live read of an element that stopped answering its query, such as a
  /// removed input or a focused Flutter password field (#3060), records an XCTest failure that ends
  /// the runner session, the snapshot only throws.
  struct ResolvedTextEntryInput {
    let element: XCUIElement
    /// Nil when the element exists but could not be snapshotted.
    let snapshot: XCUIElementSnapshot?
    let contentTranslation: TextEntryContentTranslation

    private init(element: XCUIElement, snapshot: XCUIElementSnapshot?, contentTranslation: TextEntryContentTranslation) {
      self.element = element
      self.snapshot = snapshot
      self.contentTranslation = contentTranslation
    }

    /// Reads a handle that may name an input the app has removed; nil when it names none or the read
    /// raised. The snapshot of a missing element throws only after XCTest waits about two seconds for
    /// a match, so existence is read first.
    init?(reading element: XCUIElement, contentTranslation: TextEntryContentTranslation) {
      var exists = false
      var snapshot: XCUIElementSnapshot?
      if let exception = RunnerObjCExceptionCatcher.catchException({
        exists = element.exists
        snapshot = exists ? try? element.snapshot() : nil
      }) {
        NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_READ_IGNORED_EXCEPTION=%@", exception)
        return nil
      }
      guard exists else { return nil }
      self.init(element: element, snapshot: snapshot, contentTranslation: contentTranslation)
    }

    /// Reads a handle its query has just listed, inside the caller's exception containment, so the
    /// snapshot is read first and existence only when the snapshot fails; nil when it names no element.
    init?(readingListed element: XCUIElement, contentTranslation: TextEntryContentTranslation) {
      let snapshot = try? element.snapshot()
      guard snapshot != nil || element.exists else { return nil }
      self.init(element: element, snapshot: snapshot, contentTranslation: contentTranslation)
    }

    /// Reads the only match of `query`, which spans input types under `root`; nil when it has none or
    /// several, or cannot be read. The handle for later reads is the first input of the type read.
    init?(soleMatchOf query: XCUIElementQuery, in root: XCUIElement, contentTranslation: TextEntryContentTranslation) {
      guard let snapshot = Self(reading: query.element, contentTranslation: contentTranslation)?.snapshot else { return nil }
      self.init(
        element: root.descendants(matching: snapshot.elementType).element(boundBy: 0),
        snapshot: snapshot, contentTranslation: contentTranslation
      )
    }

    var identity: TextEntryInputIdentity? {
      snapshot.map { TextEntryInputIdentity(elementType: $0.elementType, identifier: $0.identifier) }
    }

    var attributes: any XCUIElementAttributes {
      if let snapshot {
        return snapshot
      }
      return element
    }

    /// The input's screen box. Nil without a snapshot, because the live `element.frame` of a handle
    /// that stopped answering records a failure (#3060), and nil for an `.unknown` vector, because a
    /// window-local point must not dispatch as a screen point (#3899). Point dispatch refuses nil.
    var frameOnScreen: CGRect? {
      guard let frame = snapshot?.frame else { return nil }
      switch contentTranslation {
      case .known(let offset): return frame.offsetBy(dx: offset.width, dy: offset.height)
      case .none: return frame
      case .unknown: return nil
      }
    }
  }

  /// A text entry target and its input as last read. `input()` hands the last read out again until
  /// `dispatch` runs, and resolves the target again after that, so a bound target refuses an input
  /// that took its place. Each resolution moves the target to the input it read. Every post and every
  /// pause between reads goes through `dispatch`; the pause a typing plan takes itself follows a post.
  struct TextEntryReader {
    private(set) var target: TextEntryTarget
#if os(iOS) && targetEnvironment(simulator)
    var simulatorEdits: SimulatorFieldEdits?
#endif
    var focusedClear: (keyName: String, passes: Int)?
    private var lastRead: ResolvedTextEntryInput?
    private let resolve: (TextEntryTarget) throws -> ResolvedTextEntryInput?

    init(target: TextEntryTarget, resolve: @escaping (TextEntryTarget) throws -> ResolvedTextEntryInput?) {
      self.target = target.withResolvedInput(target.postFocusRead)
      lastRead = target.postFocusRead
      self.resolve = resolve
    }

    mutating func inputForClear(using runner: RunnerTests) throws -> ClearInput? {
      guard let current = try input() else { return nil }
      let existing = runner.textValueForClear(current.attributes)
      guard target.clearPreparation == .recheckFocus, existing != .empty else {
        return ClearInput(input: current, value: existing)
      }
      // Keyboard presentation can transfer focus between the tap and the first key.
      lastRead = nil
      guard let fresh = try input(), let snapshot = fresh.snapshot,
            runner.snapshotHasKeyboardFocus(snapshot) else {
        throw ClearFocusLost()
      }
      let value = runner.textValueForClear(snapshot)
      guard value != .unreadable else { throw ClearFocusLost() }
      return ClearInput(input: fresh, value: value)
    }

    mutating func input() throws -> ResolvedTextEntryInput? {
      if let lastRead {
        return lastRead
      }
      let read = try resolve(target)
      target = target.withResolvedInput(read)
      lastRead = read
      return read
    }

    /// Runs `dispatch`, which posts to the app or pauses, so the next `input()` resolves again.
    mutating func dispatch<T>(_ dispatch: () throws -> T) rethrows -> T {
      lastRead = nil
      return try dispatch()
    }
  }

  /// What one snapshot of a candidate element proved.
  enum TextEntryInputProbe: Equatable {
    case input(TextEntryInputIdentity)
    /// XCTest found no element for the query: the only error that proves absence.
    case noMatch
    /// Any other snapshot failure, such as a transient accessibility error or multiple matches.
    case unavailable
  }

  static let xCTestUITestingErrorDomain = "com.apple.dt.xctest.ui-testing.error"
  /// `snapshot()` of a query that matches nothing, as for an input the app removed. A query with
  /// several matches throws 10006 and one into an app that is not running throws 10001.
  static let xCTestNoMatchesErrorCode = 10008

  /// Classifies a candidate's `snapshot()` error: only XCTest's no-match proves the input is gone.
  static func textEntryInputProbe(snapshotError error: Error) -> TextEntryInputProbe {
    let error = error as NSError
    return error.domain == xCTestUITestingErrorDomain && error.code == xCTestNoMatchesErrorCode
      ? .noMatch
      : .unavailable
  }

  /// Repair clears and retypes whatever input resolves, so it needs an identity that a
  /// successor input cannot share. An unbound target keeps its unguarded repair.
  static func textEntryRepairCanTarget(boundIdentity: TextEntryInputIdentity?) -> Bool {
    boundIdentity?.isDistinguishable ?? true
  }

  /// What confirmed that a focus tap's input took focus.
  enum TextEntryFocusEvidence {
    /// tvOS moves focus with the focus engine, so there is nothing to wait for.
    case focusEngine
    /// The app-wide focus query named a text input (not iOS).
    case focusedInput
    /// The tapped input's own read reports keyboard focus. That read is the focus step's post-focus
    /// read.
    case inputReportsKeyboardFocus(ResolvedTextEntryInput)
    /// A software keyboard appeared after the tap, so some input took focus.
    case keyboardAppeared
    /// The app-wide keyboard-focus query answered with the tapped input.
    case focusQueryMatchesInput

    /// The log line that records the evidence and the number of focus polls: `logMarker`, the name, then `polls=<n>`.
    static let logMarker = "AGENT_DEVICE_RUNNER_TEXT_ENTRY_FOCUS evidence="
    static let inputReportsKeyboardFocusName = "input-reports-keyboard-focus"

    /// The name `runner.log` records.
    var name: String {
      switch self {
      case .focusEngine: return "focus-engine"
      case .focusedInput: return "focused-input"
      case .inputReportsKeyboardFocus: return Self.inputReportsKeyboardFocusName
      case .keyboardAppeared: return "keyboard-appeared"
      case .focusQueryMatchesInput: return "focus-query-matches-input"
      }
    }
  }

  struct TextEntryStabilization {
    let element: XCUIElement?
    /// Nil when nothing confirmed focus before the focus timeout.
    let evidence: TextEntryFocusEvidence?
    /// The focus polls that ran, which is 1 when the first poll confirmed focus.
    let polls: Int

    var focusConfirmed: Bool { evidence != nil }
  }

  struct TextEntryTapWitness {
    let element: XCUIElement
    let bundleId: String?
    let processIdentifier: Int?

    func matches(bundleId: String?, processIdentifier: Int?) -> Bool {
      self.bundleId == bundleId && self.processIdentifier == processIdentifier
    }
  }

  /// Clears the reader's input. Every post goes through `reader.dispatch` and every read back through
  /// `reader.input()`, so a bound target's clear stops at an input that took its place. On iOS a
  /// readable value is selected whole and deleted, wherever the caret is, and a masked value gets
  /// deletes before any caret tap. Otherwise, or when text is left, delete bursts run from the caret,
  /// and a value longer than one burst is read again after each burst until it reads empty, stops
  /// shortening, or has had at least one burst more than it needs. Returns `.clearNotObserved` when a
  /// simulator HID clear stopped with text possibly left, so the caller types nothing.
  /// `endsEntry` says that no text follows the clear.
  func clearTextInput(
    app: XCUIApplication,
    reader: inout TextEntryReader,
    endsEntry: Bool
  ) throws -> TextEntryFailure? {
    do {
      return try clearBoundInput(app: app, reader: &reader, endsEntry: endsEntry)
    } catch is ClearFocusLost {
      return .clearNotObserved
    }
  }

  struct ClearFocusLost: Error {}

  /// A missing read does not release the focus requirement. A later resolution may
  /// find the same bound field present again, but no longer accepting keyboard input.
  func inputForTextPost(_ reader: inout TextEntryReader) throws -> ResolvedTextEntryInput? {
    guard let current = try reader.input() else { return nil }
    if let clear = reader.focusedClear, current.snapshot.map({ snapshotHasKeyboardFocus($0) }) != true {
      NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_CLEAR route=element keys=%@ passes=%d stopped=focus-lost", clear.keyName, clear.passes)
      throw ClearFocusLost()
    }
    return current
  }

  private func clearBoundInput(
    app: XCUIApplication,
    reader: inout TextEntryReader,
    endsEntry: Bool
  ) throws -> TextEntryFailure? {
    // Skip the clear only for confirmed empty text. A masked or unknown value still needs it.
    guard let clear = try reader.inputForClear(using: self), clear.value != .empty else { return nil }
#if os(iOS) && targetEnvironment(simulator)
    if let edits = reader.simulatorEdits {
      if case .text(let value) = clear.value, reader.dispatch({ edits.field.select(value) }) {
        return try deleteSimulatorSelection(edits.keyboard, value: value, reader: &reader)
      }
      // Nothing is edited yet, but selecting can move the focus: no key goes out before a fresh read.
      NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_ROUTE route=simulator-field-edits outcome=unavailable reason=the text could not be selected")
      reader.simulatorEdits = nil
      guard let snapshot = try reader.input()?.snapshot, snapshotHasKeyboardFocus(snapshot) else { return .clearNotObserved }
      return try clearBoundInput(app: app, reader: &reader, endsEntry: endsEntry)
    }
#endif
    let input = clear.input
    let defersCaretTap = reader.target.clearPreparation != .positionCaret
    var valueLength = input.attributes.shownText.trimmingCharacters(in: .whitespacesAndNewlines).count
#if os(iOS)
    // A masked value cannot aim the caret tap, which lands at the field's right edge, where an app
    // often draws a show/hide control: pressing it swaps the input (tester-army/e2e#1631). iOS clears
    // a secure field on its first delete after the field takes focus, and deletes from a caret left
    // at the end reach the rest, so deletes go first and the caret moves only for masked text left.
    if textValueRead(for: input.attributes) == .unreadable {
      // Deletes or text sent to a field without focus record an XCTest failure, which tears down the
      // runner. The focus step can leave focus unconfirmed, so the field gets the readiness repeat at
      // its center, clear of a control at the edge, even when it is empty and needs no clear.
      if input.snapshot.map({ snapshotHasKeyboardFocus($0) }) != true {
        try reader.dispatch { try retapAt(read: input, app: app, element: input.element) }
        try requireKeyboardFocus(&reader)
      }
      if maskedTextShown(by: input) == .empty {
        NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_CLEAR route=masked-skip shown=empty")
        return nil
      }
      let burst = Self.textClearBurst(valueLength: valueLength)
      reader.dispatch { input.element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: burst)) }
      // An input that stops answering (#3060) goes on to the caret tap and burst below.
      if let cleared = try reader.input() {
        let shown = maskedTextShown(by: cleared)
        NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_CLEAR route=masked-deletes shown=%@", String(describing: shown))
        if shown != .text {
          return nil
        }
      }
    }
#endif
    // The tap also focuses the field, which a clear can reach with focus unconfirmed.
#if !os(tvOS)
    if !defersCaretTap {
      try reader.dispatch { try moveCaretToEnd(app: app, input: input) }
      do {
        try requireKeyboardFocus(&reader)
      } catch is TextEntryFocusNotConfirmed where textValueRead(for: input.attributes) == .unreadable {
        // An unreadable value already got its deletes above.
        throw ClearFocusLost()
      }
    }
#endif
    // An input that stops answering once focused (#3060) cannot be read back, so it gets one burst.
    guard try reader.input() != nil else {
      let burst = Self.textClearBurst(valueLength: valueLength)
      reader.dispatch { input.element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: burst)) }
      return nil
    }
#if os(iOS)
    // The tap aims at the end of what the field shows, which a long value has scrolled past, so
    // bursts from there reach only what is before the caret (#3851). Select all reaches all of it, but
    // only a read can show it took: a masked field can ignore it, so an unreadable value keeps the
    // bursts alone.
    if clear.value != .unreadable {
      var passes = 0
      var clearStopped = false
      // Placeholder text that a pass leaves in place gets no more passes: a web or custom field
      // that reports its placeholder while empty reads the same after every one.
      let placeholderText = clear.value == .placeholder ? TextValueRead.text(input.attributes.shownText) : nil
      let readsPlaceholderAsEmpty = placeholderText == nil
#if targetEnvironment(simulator)
      var keys = ClearKeys.xCTest
      // The value before the latest HID Delete. The app handles a HID key press after it is
      // dispatched, so the read that follows waits for the value to move off it.
      var hidPassBaseline: TextValueRead?
#else
      let keys = ClearKeys.xCTest
#endif
      let outcome = try Self.clearUntilEmpty(
        clearOnce: {
          guard let input = try inputForTextPost(&reader) else {
            return .stop
          }
          passes += 1
#if targetEnvironment(simulator)
          // Never switch routes after the first key. A failed HID dispatch can have sent key-down.
          if passes == 1, input.snapshot.map({ snapshotHasKeyboardFocus($0) }) == true {
            keys = Self.simulatorClearKeys(endsEntry: endsEntry)
            reader.focusedClear = (keys.name, passes)
          }
          reader.focusedClear?.passes = passes
          if case .simulatorHIDDelete = keys {
            hidPassBaseline = textValueRead(for: input.attributes, treatingPlaceholderAsEmpty: readsPlaceholderAsEmpty)
          }
#endif
          let failure = reader.dispatch {
            keys.send(
              selectAll: { input.element.typeKey("a", modifierFlags: .command) },
              delete: { input.element.typeText(XCUIKeyboardKey.delete.rawValue) }
            )
          }
          if let failure {
            NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_CLEAR keys=%@ stopped=%@", keys.name, failure)
            clearStopped = true
            return .stop
          }
          return .posted
        },
        read: {
          var read = textValueRead(for: try inputForTextPost(&reader)?.attributes, treatingPlaceholderAsEmpty: readsPlaceholderAsEmpty)
#if targetEnvironment(simulator)
          if let baseline = hidPassBaseline {
            read = try awaitHIDClearRead(first: read, baseline: baseline) {
              reader.dispatch { sleepFor(TextEntryTiming.pollInterval) }
              return textValueRead(for: try inputForTextPost(&reader)?.attributes, treatingPlaceholderAsEmpty: readsPlaceholderAsEmpty)
            }
          }
#endif
          return read == placeholderText ? .text("") : read
        }
      )
      NSLog(
        "AGENT_DEVICE_RUNNER_TEXT_ENTRY_CLEAR route=element keys=%@ passes=%d outcome=%@",
        keys.name, passes, String(describing: outcome)
      )
      if clearStopped { return .clearNotObserved }
      // Text left after every pass goes to the bursts; an input that no longer resolves is not typed into.
      guard outcome == .notCleared,
            let remaining = try inputForTextPost(&reader).flatMap({ editableTextValue(for: $0.attributes, treatingPlaceholderAsEmpty: true) })
      else {
        return nil
      }
      valueLength = remaining.count
    }
#endif
    if defersCaretTap {
      guard let fallbackInput = try inputForTextPost(&reader) else {
        return nil
      }
#if !os(tvOS)
      try reader.dispatch { try moveCaretToEnd(app: app, input: fallbackInput) }
#endif
      guard try inputForTextPost(&reader) != nil else {
        if reader.focusedClear != nil { return nil }
        let burst = Self.textClearBurst(valueLength: valueLength)
        reader.dispatch { fallbackInput.element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: burst)) }
        return nil
      }
    }
    for _ in 0...(valueLength / Self.maxTextClearBurst + 1) {
      guard let input = try inputForTextPost(&reader) else {
        return nil
      }
      let burst = Self.textClearBurst(valueLength: valueLength)
      reader.dispatch { input.element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: burst)) }
      // Even the last burst can make the field resign before replacement.
      if reader.focusedClear != nil { _ = try inputForTextPost(&reader) }
      guard burst < valueLength + Self.textClearSlack,
            let remaining = try inputForTextPost(&reader).flatMap({ editableTextValue(for: $0.attributes, treatingPlaceholderAsEmpty: true) }),
            Self.textClearContinues(clearedLength: valueLength, remainingLength: remaining.count)
      else {
        return nil
      }
      valueLength = remaining.count
    }
    return nil
  }

  /// How the element clear deletes the text its XCTest Command-A selected.
  enum ClearKeys {
    case xCTest
    case simulatorHIDDelete(() -> String?)

    var name: String {
      switch self {
      case .xCTest: return "xctest"
      case .simulatorHIDDelete: return "simulator-hid-delete"
      }
    }

    func send(selectAll: () -> Void, delete: () -> Void) -> String? {
      selectAll()
      switch self {
      case .xCTest:
        delete()
        return nil
      case .simulatorHIDDelete(let press):
        return press()
      }
    }
  }

#if os(iOS) && targetEnvironment(simulator)
  struct SimulatorFieldEdits {
    let field: RunnerSimulatorField
    let keyboard: RunnerSimulatorKeyboard
  }

  /// Everything the field-edit route needs, or nil with the reason logged. Edits and
  /// selects nothing, so the caller can still choose the normal route.
  static func simulatorFieldEdits(
    prepare: (AutoreleasingUnsafeMutablePointer<NSString?>) -> RunnerSimulatorKeyboard? = RunnerSimulatorKeyboard.prepare(failure:),
    bind: () -> RunnerSimulatorField?
  ) -> SimulatorFieldEdits? {
    var failure: NSString?
    guard let keyboard = prepare(&failure), let field = bind() else {
      NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_ROUTE route=simulator-field-edits outcome=unavailable reason=%@",
            failure ?? "the focused field could not be bound")
      return nil
    }
    NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_ROUTE route=simulator-field-edits")
    return SimulatorFieldEdits(field: field, keyboard: keyboard)
  }

  private func deleteSimulatorSelection(
    _ keyboard: RunnerSimulatorKeyboard, value: String, reader: inout TextEntryReader
  ) throws -> TextEntryFailure? {
    reader.focusedClear = ("simulator-field-edits", 1)
    guard reader.dispatch({ keyboard.pressDelete() == nil }) else {
      return .clearNotObserved
    }
    let first = textValueRead(for: try inputForTextPost(&reader)?.attributes, treatingPlaceholderAsEmpty: true)
    let observed = try awaitHIDClearRead(first: first, baseline: .text(value)) {
      reader.dispatch { sleepFor(TextEntryTiming.pollInterval) }
      return textValueRead(for: try inputForTextPost(&reader)?.attributes, treatingPlaceholderAsEmpty: true)
    }
    guard case .text("") = observed else { return .clearNotObserved }
    return nil
  }

  /// Command-A hides the software keyboard. Before iOS 27 the next XCTest key record brings it back,
  /// but a HID Delete leaves it hidden for about 1 s. Typed text is such a record; an entry that ends
  /// with the clear sends its Delete as one.
  static func simulatorClearKeys(
    endsEntry: Bool,
    prepare: (AutoreleasingUnsafeMutablePointer<NSString?>) -> RunnerSimulatorKeyboard? = RunnerSimulatorKeyboard.prepare(failure:)
  ) -> ClearKeys {
    if #unavailable(iOS 27.0), endsEntry { return .xCTest }
    var failure: NSString?
    guard let keyboard = prepare(&failure) else {
      NSLog("AGENT_DEVICE_RUNNER_TEXT_ENTRY_CLEAR keys=simulator-hid-delete outcome=unavailable fallback=xctest reason=%@", failure ?? "unknown")
      return .xCTest
    }
    return .simulatorHIDDelete(keyboard.pressDelete)
  }

  /// The read after a HID Delete, which the app may not have handled yet: reads again until the
  /// value differs from `baseline`, the value before the pass, or `hidClearObservationWindow` ends.
  /// A field that refused the edit keeps its value, so the last read stands. A Delete the app
  /// handles after the window has landed by the time the next pass's XCTest Command-A returns.
  private func awaitHIDClearRead(
    first: TextValueRead,
    baseline: TextValueRead,
    poll: () throws -> TextValueRead
  ) throws -> TextValueRead {
    let deadline = Date().addingTimeInterval(TextEntryTiming.hidClearObservationWindow)
    var read = first
    while read == baseline && Date() < deadline {
      read = try poll()
    }
    return read
  }
#endif

  /// Extra deletes past a value's length, for whitespace its normalized read trimmed.
  private static let textClearSlack = 8

  /// The most deletes one clear burst sends. A longer value takes more bursts.
  private static let maxTextClearBurst = 120

  /// Deletes for one clear burst on a value of `valueLength` characters, at least 24 for a value
  /// that reads empty but may not be.
  static func textClearBurst(valueLength: Int) -> Int {
    let base = valueLength == 0 ? 24 : valueLength + textClearSlack
    return max(24, min(maxTextClearBurst, base))
  }

  /// Whether a clear sends another burst after one sized from `clearedLength` characters left
  /// `remainingLength`. Each burst must shorten the value, so a field that ignores deletes or
  /// rewrites its value ends the clear instead of looping; the fill's verification reports what
  /// remains.
  static func textClearContinues(clearedLength: Int, remainingLength: Int) -> Bool {
    remainingLength > 0 && remainingLength < clearedLength
  }

  /// What a masked field shows about its text.
  enum MaskedTextShown: Equatable {
    /// No text, or a placeholder that is not itself a mask: the field is empty.
    case empty
    /// A placeholder that is itself a mask, which text of the same length shows too.
    case maskPlaceholder
    /// Anything else, such as a mask other than the placeholder: text may be in the field.
    case text
  }

  static func maskedTextShown(value: String, showsPlaceholder: Bool) -> MaskedTextShown {
    let shown = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if shown.isEmpty {
      return .empty
    }
    if showsPlaceholder {
      return isMaskedTextValue(shown) ? .maskPlaceholder : .empty
    }
    return .text
  }

  /// `maskedTextShown(value:showsPlaceholder:)` for `input`, with the placeholder rule the shared read uses.
  func maskedTextShown(by input: ResolvedTextEntryInput) -> MaskedTextShown {
    let value = input.attributes.shownText
    return Self.maskedTextShown(value: value, showsPlaceholder: isPlaceholderValue(value, for: input.attributes))
  }

  func isTextEntryElement(_ element: XCUIElement) -> Bool {
    switch element.elementType {
    case .textField, .secureTextField, .searchField, .textView:
      return true
    default:
      return false
    }
  }

  func resolveTextEntryMode(_ command: Command) -> TextTypingRepairMode {
    switch command.textEntryMode {
    case "append":
      return .append
    case "replace":
      return .replacement
    default:
      return .none
    }
  }

  /// Resolves the target's input, with the snapshot the resolution read it through. A bound target
  /// accepts only an input whose snapshot carries its bound identity, so every post, read-back,
  /// verification poll, and repair refuses an input that took the bound one's place. Every search runs
  /// under the element search's roots, so a lit-panel refusal propagates.
  func resolveTextEntryInput(app: XCUIApplication, target: TextEntryTarget) throws -> ResolvedTextEntryInput? {
    guard let boundIdentity = target.boundIdentity else {
      return try resolveUnboundTextEntryInput(app: app, target: target)
    }
    func boundInput(_ candidate: XCUIElement) -> ResolvedTextEntryInput? {
      guard let input = ResolvedTextEntryInput(reading: candidate, contentTranslation: target.contentTranslation),
        input.identity == boundIdentity else { return nil }
      return input
    }
#if os(iOS) && targetEnvironment(simulator)
    // The keyboard moves the reply bar. Only the original accessibility element can keep the
    // binding, never another unnamed text view that now occupies the same point.
    if target.origin == .notificationReply {
      guard let editor = target.element, let input = boundInput(editor), let snapshot = input.snapshot,
            snapshot.isEnabled, snapshotHasKeyboardFocus(snapshot) else { return nil }
      return input
    }
#endif
    if target.origin == .focusedInput, let focused = focusedTextInput(app: app), let input = boundInput(focused) {
      return input
    }
    if let element = target.element, let input = boundInput(element) {
      return input
    }
    if let input = target.inputAtRefreshPoint,
       let read = textInputIfStillResolves(input, contentTranslation: target.contentTranslation) {
      return read
    }
    if target.inputAtRefreshPoint == nil,
       let refreshPoint = target.refreshPoint,
       case .matches(let candidates) = try probeTextInputs(app: app, point: refreshPoint, contentTranslation: target.contentTranslation),
       let match = candidates.first(where: { $0.identity == boundIdentity }) {
      return match
    }
    if let focused = focusedTextInput(app: app), let input = boundInput(focused) {
      return input
    }
    if let byIdentifier = try boundTextEntryInputQuery(app: app, identity: boundIdentity),
       let input = boundInput(byIdentifier) {
      return input
    }
    return nil
  }

  /// Whether a bound target's input is proven gone: XCTest found no match for it, or a different
  /// input answers in its place, and nothing at its point carries its identity. A failed probe
  /// proves nothing; a lit-panel refusal propagates. Unbound targets and unidentified inputs
  /// without an element cannot be proven gone.
  func boundTextEntryInputIsGone(app: XCUIApplication, target: TextEntryTarget) throws -> Bool {
    guard let boundIdentity = target.boundIdentity else {
      return false
    }
    let byIdentifier = try boundTextEntryInputQuery(app: app, identity: boundIdentity)
    guard let query = byIdentifier ?? target.element else {
      return false
    }
    switch probeTextEntryInput(query) {
    case .input(let identity) where identity != boundIdentity:
      break
    case .noMatch:
      break
    case .input, .unavailable:
      return false
    }
    guard let refreshPoint = target.refreshPoint else {
      return true
    }
    switch try probeTextInputs(app: app, point: refreshPoint, contentTranslation: target.contentTranslation) {
    case .absent:
      return true
    case .matches(let candidates):
      return candidates.allSatisfy { $0.identity != boundIdentity }
    case .unavailable:
      return false
    }
  }

  /// The query, under the element search's roots, for an input whose identifier is distinctive.
  private func boundTextEntryInputQuery(app: XCUIApplication, identity: TextEntryInputIdentity) throws -> XCUIElement? {
    guard identity.isDistinguishable else {
      return nil
    }
    let queries = try elementQueries(app: app, matching: identity.elementType).map {
      $0.matching(identifier: identity.identifier)
    }
    return (queries.count == 1 ? queries.first : queries.first { $0.count > 0 })?.element
  }

  /// Snapshots one candidate: its identity, a proven no-match, or a failure that proves nothing.
  func probeTextEntryInput(_ element: XCUIElement) -> TextEntryInputProbe {
    var probe = TextEntryInputProbe.unavailable
    let (_, exception) = catchingObjCException(fallback: ()) {
      do {
        let snapshot = try element.snapshot()
        probe = .input(TextEntryInputIdentity(elementType: snapshot.elementType, identifier: snapshot.identifier))
      } catch {
        probe = Self.textEntryInputProbe(snapshotError: error)
      }
    }
    return exception == nil ? probe : .unavailable
  }

  /// Resolution for a target not bound to an input yet: the first element that exists.
  private func resolveUnboundTextEntryInput(app: XCUIApplication, target: TextEntryTarget) throws -> ResolvedTextEntryInput? {
    let read = { (element: XCUIElement) in
      ResolvedTextEntryInput(reading: element, contentTranslation: target.contentTranslation)
    }
    if target.origin == .focusedInput, let focused = focusedTextInput(app: app).flatMap(read) {
      return focused
    }
    if let element = target.element, let input = read(element) {
      return input
    }
    if let refreshPoint = target.refreshPoint,
       let refreshed = try textInputCandidatesAt(app: app, point: refreshPoint, contentTranslation: target.contentTranslation).first {
      return refreshed
    }
    return focusedTextInput(app: app).flatMap(read)
  }

  private func moveCaretToEnd(app: XCUIApplication, input: ResolvedTextEntryInput) throws {
#if os(tvOS)
    return
#else
    // Both the point AND its dispatch must stay off the handle: this runs AFTER the command's own
    // focus tap, and an input that stopped answering its resolving query on focus (#3060) makes
    // every post-focus handle touch a recorder — `element.frame` records directly, and an
    // element-anchored `coordinate(...).tap()` re-runs that same query to resolve its anchor when
    // the action executes. The input's snapshot, read with nothing dispatched since, proves the handle
    // answered moments earlier, not that it still answers at tap-dispatch time. So the point comes
    // from the snapshot frame and
    // goes out app-relative through `tapAt`, which resolves no element at all — the shape
    // `waitForTextEntryReadinessAfterTap` settled on in #3237. With no trustworthy frame, or a
    // zero-size one (how a departed handle reads), there is no point to dispatch — an edge-tap
    // from a frame the field moved after records a failure or navigates away, the shape
    // `clearTextInput`'s comment refuses — so degrade to the caller's point-free delete burst.
    guard let frame = input.frameOnScreen, !frame.isEmpty else {
      return
    }
    try tapInputAgain(
      app: app,
      point: CGPoint(x: frame.minX + max(2, frame.width - 4), y: frame.minY + max(2, frame.height / 2))
    )
#endif
  }

  /// What a text entry element's value says about its text.
  enum TextValueRead: Equatable {
    case text(String)
    /// The value carries no information about the text: a secure field, or a masked value.
    case unreadable
    /// The read could not answer, or no input resolves.
    case unavailable

    func warmupReadIsPending(expectedText: String) -> Bool {
      switch self {
      case .text(let value): return value != expectedText
      case .unreadable: return false
      case .unavailable: return true
      }
    }
  }

  /// What a text entry element's accessibility value says about its text. The one owner of the
  /// "value unreadable" rule: a `.secureTextField`, or a plain field whose value is a password
  /// mask, as a React Native `secureTextEntry` input reports (tester-army/e2e#872). Every route
  /// that decides readability reads through here, so none can disagree with another.
  func textValueRead(
    for element: (any XCUIElementAttributes)?,
    treatingPlaceholderAsEmpty: Bool = false
  ) -> TextValueRead {
    guard let element else {
      return .unavailable
    }
    let elementType = element.elementType
    switch elementType {
    case .textField, .searchField, .textView:
      let value = element.shownText
      if treatingPlaceholderAsEmpty && isPlaceholderValue(value, for: element) {
        return .text("")
      }
      return Self.textValueRead(elementType: elementType, value: value)
    default:
      return Self.textValueRead(elementType: elementType, value: "")
    }
  }

  /// `textValueRead(for:)` with the element's type and value already read, so the rule is
  /// exercisable without an element.
  static func textValueRead(elementType: XCUIElement.ElementType, value: String) -> TextValueRead {
    switch elementType {
    case .secureTextField:
      return .unreadable
    case .textField, .searchField, .textView:
      return isMaskedTextValue(value) ? .unreadable : .text(value)
    default:
      return .unavailable
    }
  }

  /// The element's text when it can be read, nil when it is unreadable or unavailable. Callers
  /// that need the two told apart read `textValueRead(for:)` instead.
  func editableTextValue(
    for element: (any XCUIElementAttributes)?,
    treatingPlaceholderAsEmpty: Bool = false
  ) -> String? {
    guard case .text(let value) = textValueRead(
      for: element,
      treatingPlaceholderAsEmpty: treatingPlaceholderAsEmpty
    ) else {
      return nil
    }
    return value
  }

  /// A masked placeholder can hide text of the same length, so it cannot prove emptiness. Nor can a
  /// snapshot that reports the placeholder.
  func textValueForClear(_ attributes: (any XCUIElementAttributes)?) -> ClearInput.Value {
    guard let attributes, let value = editableTextValue(for: attributes, treatingPlaceholderAsEmpty: true) else {
      return .unreadable
    }
    if !value.isEmpty { return .text(value) }
    if Self.isMaskedTextValue(attributes.shownText) { return .unreadable }
    return textThatReadsLikeThePlaceholder(attributes) == nil ? .empty : .placeholder
  }

  /// The value a snapshot reports when it is the field's placeholder string, nil for anything else.
  /// On iOS 27 the snapshot of an empty UIKit, SwiftUI or React Native field has no value. The live
  /// `XCUIElement.value` answers with the placeholder for it, so a live element proves nothing.
  func textThatReadsLikeThePlaceholder(_ attributes: any XCUIElementAttributes) -> String? {
#if os(iOS)
    guard attributes is any XCUIElementSnapshot else { return nil }
    let shown = attributes.shownText
    guard !Self.isMaskedTextValue(shown),
          Self.textMatchesPlaceholder(shown, placeholder: attributes.placeholderValue) else { return nil }
    return shown
#else
    return nil
#endif
  }

  /// Whether an accessibility value is a masked rendering of a secure field: one or more
  /// password bullets and nothing else. The bullet count need not match the typed length, so
  /// such a value carries no information about what the field holds. A field whose real text is
  /// only bullets is unreadable too, so a failed fill into it reports unverified, not a mismatch.
  static func isMaskedTextValue(_ value: String) -> Bool {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      return false
    }
    return trimmed.allSatisfy { Self.passwordMaskCharacters.contains($0) }
  }

  /// U+2022 is what UIKit renders for a secure field; U+25CF is the other bullet some custom
  /// inputs substitute for it.
  private static let passwordMaskCharacters: Set<Character> = ["\u{2022}", "\u{25CF}"]

  private func isPlaceholderValue(_ value: String, for element: any XCUIElementAttributes) -> Bool {
    Self.textMatchesPlaceholder(value, placeholder: element.placeholderValue)
      || value.trimmingCharacters(in: .whitespacesAndNewlines) == "Text input field"
  }

  static func textMatchesPlaceholder(_ text: String, placeholder: String?) -> Bool {
    let normalizedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !normalizedText.isEmpty else { return false }
    let normalizedPlaceholder = placeholder?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return !normalizedPlaceholder.isEmpty && normalizedText == normalizedPlaceholder
  }
}

private extension XCUIElementAttributes {
  /// The value as text, "" without one.
  var shownText: String { String(describing: value ?? "") }
}
