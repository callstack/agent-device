import XCTest

// Target-bound observations and the replacement read-back policy.
// The wire shape mirrors the cross-platform `FillUnconfirmedVerification` in
// packages/contracts/src/fill-evidence.ts.
extension RunnerTests {
  /// The element a replacement typed into, named the way the shared fill evidence names a target.
  struct TextEntryElementIdentity: Equatable {
    let identifier: String?
    let elementType: String
    let frame: CGRect

    /// Same element across the entry: a stable accessibility identifier when either side has one,
    /// otherwise the same element type at the same frame.
    func isSameElement(as other: TextEntryElementIdentity) -> Bool {
      if identifier != nil || other.identifier != nil {
        return identifier == other.identifier
      }
      return elementType == other.elementType && frame == other.frame
    }
  }

  /// A field's readable value and identity, sampled once.
  struct TextEntryObservation: Equatable {
    let value: String
    let identity: TextEntryElementIdentity
    let isFocused: Bool
    /// The reported text when it is the placeholder string, which `value` reads as empty.
    var placeholderText: String? = nil

    /// Takes the placeholder string for text when `baseline`, the same field before typing, was empty
    /// and did not report it.
    func resolvingPlaceholder(after baseline: TextEntryObservation?) -> TextEntryObservation {
      guard let placeholderText, let baseline, baseline.value.isEmpty, baseline.placeholderText == nil,
            identity.isSameElement(as: baseline.identity) || isMovedWhileFocused(since: baseline)
      else { return self }
      return TextEntryObservation(value: placeholderText, identity: identity, isFocused: isFocused)
    }

    /// Same value on the same element; a frame change alone on an identified field is not a change.
    func isSettled(with other: TextEntryObservation) -> Bool {
      value == other.value && identity.isSameElement(as: other.identity)
    }

    /// An element without an identifier that kept focus but moved: a bottom search bar rises above
    /// the keyboard and widens once the first characters arrive, so its frame before typing never
    /// matches the read-back.
    func isMovedWhileFocused(since baseline: TextEntryObservation) -> Bool {
      identity.identifier == nil && baseline.identity.identifier == nil
        && identity.elementType == baseline.identity.elementType
        && isFocused && baseline.isFocused
    }
  }

  /// The result of clearing a field that showed its placeholder string, nil when the same field no
  /// longer shows one. A string left in place means the field refused the deletes or, like a web
  /// field, reports its placeholder while empty. The keyboard can move an unidentified field between
  /// the reads, so there the same string has to match too. A read of another field, or no read,
  /// proves nothing about this one.
  static func unprovenPlaceholderClear(
    before: TextEntryObservation?, after: TextEntryObservation?
  ) -> TextEntryResult? {
    guard let before, let text = before.placeholderText else { return nil }
    guard let after,
          after.identity.isSameElement(as: before.identity)
            || (after.isMovedWhileFocused(since: before) && after.placeholderText == text)
    else {
      return TextEntryResult(verified: nil, repaired: false, expectedText: "", observedText: nil)
    }
    guard let shown = after.placeholderText else { return nil }
    return TextEntryResult(
      verified: nil, repaired: false, expectedText: "", observedText: shown,
      unconfirmed: TextEntryUnconfirmedEvidence(
        requested: "", before: text, after: shown, target: after.identity
      )
    )
  }

  /// Target-bound evidence that the entry changed the field while its value cannot confirm the text.
  struct TextEntryUnconfirmedEvidence: Equatable {
    let requested: String
    let before: String
    let after: String
    let target: TextEntryElementIdentity
  }

  struct ReplacementTextEntryConfirmation {
    private let requested: String
    private let baseline: TextEntryObservation?
    private let replacesSelection: Bool
    private var deadline: Date
    private var latest: TextEntryObservation?
    private var stableSince: Date

    init(requested: String, baseline: TextEntryObservation?, startedAt: Date, replacesSelection: Bool = false) {
      self.requested = requested
      self.replacesSelection = replacesSelection
      self.baseline = baseline
      deadline = startedAt.addingTimeInterval(TextEntryTiming.replacementSettleCeiling)
      stableSince = startedAt
    }

    mutating func observe(_ observed: TextEntryObservation, at sampledAt: Date) -> TextEntryResult? {
      let observed = observed.resolvingPlaceholder(after: baseline)
      // A late first read still needs one stability window.
      if latest == nil {
        deadline = max(deadline, sampledAt.addingTimeInterval(TextEntryTiming.verificationStabilityWindow))
      }
      if latest.map({ observed.isSettled(with: $0) }) != true { stableSince = sampledAt }
      latest = observed
      let result = RunnerTests.replacementTextEntryResult(
        requested: requested, baseline: baseline, observed: observed, replacesSelection: replacesSelection
      )
      let settled = sampledAt.timeIntervalSince(stableSince) >= TextEntryTiming.verificationStabilityWindow
      if settled && (result.verified != false || sampledAt >= deadline) {
        return result
      }
      if sampledAt >= deadline {
        return TextEntryResult(
          verified: nil, repaired: false, expectedText: requested, observedText: observed.value,
          failure: .commitNotObserved
        )
      }
      return nil
    }
  }

  /// Literal read-back policy; a mismatch does not establish why the app changed the text.
  /// Without a clear (`replacesSelection`), `baseline` holds the old text, which can contain the separators
  /// that the field adds to the request. Only then, the request's own letters and digits are no mismatch.
  static func replacementTextEntryResult(
    requested: String,
    baseline: TextEntryObservation?,
    observed: TextEntryObservation?,
    replacesSelection: Bool = false
  ) -> TextEntryResult {
    func result(_ verified: Bool?) -> TextEntryResult {
      TextEntryResult(
        verified: verified, repaired: false, expectedText: requested, observedText: observed?.value,
        placeholderText: observed?.placeholderText
      )
    }
    guard let observed else { return result(nil) }
    let request = observed.identity.elementType == elementTypeNamesByRawValue[XCUIElement.ElementType.textView.rawValue]
      ? requested : textEntryRequestWithoutSubmitKeys(requested)
    let exact = observed.value == requested || observed.value == request
    if let baseline, !baseline.identity.isSameElement(as: observed.identity) {
      // Focus does not tell a moved field from an unidentified field that replaced it, so only an
      // exact read-back passes.
      return result(exact && observed.isMovedWhileFocused(since: baseline))
    }
    if exact { return result(true) }
    // Any non-matching single-line submit result remains unverified, even a partial value.
    if request != requested { return result(nil) }
    guard !request.isEmpty, let baseline else { return result(false) }
    func lettersAndDigits(_ text: String) -> String { text.filter { $0.isLetter || $0.isNumber } }
    let onlyFormatted = replacesSelection && !lettersAndDigits(baseline.value).isEmpty
      && lettersAndDigits(observed.value) == lettersAndDigits(request)
    if !onlyFormatted, isOrderedSubsequence(observed.value, of: baseline.value + request) { return result(false) }
    return TextEntryResult(
      verified: nil,
      repaired: false,
      expectedText: requested,
      observedText: observed.value,
      unconfirmed: TextEntryUnconfirmedEvidence(
        requested: requested,
        before: baseline.value,
        after: observed.value,
        target: observed.identity
      )
    )
  }

  /// The readable value and identity in the snapshot a resolution read; nil when no input resolved,
  /// the resolution could not snapshot it, or its value is unreadable (secure fields).
  func textEntryObservation(for input: ResolvedTextEntryInput?) -> TextEntryObservation? {
    guard let snapshot = input?.snapshot,
          let value = editableTextValue(for: snapshot, treatingPlaceholderAsEmpty: true)
    else {
      return nil
    }
    return TextEntryObservation(
      value: value,
      identity: TextEntryElementIdentity(
        identifier: snapshot.identifier.isEmpty ? nil : snapshot.identifier,
        elementType: elementTypeName(snapshot.elementType),
        frame: snapshot.frame
      ),
      isFocused: snapshotHasFocus(snapshot),
      placeholderText: textThatReadsLikeThePlaceholder(snapshot)
    )
  }

  /// The text a request leaves in the field once trailing submit keys are pressed rather than typed.
  static func textEntryRequestWithoutSubmitKeys(_ text: String) -> String {
    var request = text
    // "\r\n" is one grapheme cluster, so the "\n" and "\r" suffixes never match it.
    while request.hasSuffix("\r\n") || request.hasSuffix("\n") || request.hasSuffix("\r") {
      request.removeLast()
    }
    return request
  }

  /// Whether every character of `candidate` appears in `text` in the same order.
  static func isOrderedSubsequence(_ candidate: String, of text: String) -> Bool {
    var remaining = text[...]
    for character in candidate {
      guard let match = remaining.firstIndex(of: character) else {
        return false
      }
      remaining = remaining[remaining.index(after: match)...]
    }
    return true
  }
}
