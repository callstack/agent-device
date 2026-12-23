import Foundation

/// Which of an alert's buttons an `accept` or `dismiss` activates, decided on the button labels
/// alone, so the rule is checkable without a screen.
///
/// Only English labels rank. Earlier label preferences win; equal-rank buttons refuse rather than
/// use their order. `dismiss` activates only a recognized decline label. An unknown decline cannot
/// be identified from labels or button position: system alert buttons expose no role, and a
/// positional guess would tap an affirmative and record an authorization (#3627). A label that
/// ranks for neither action is therefore refused with no tap, and the caller names the button with
/// `alert accept|dismiss --label`.
///
/// The one exception is a dismiss-popup surface itself: its native accessibility marker is the
/// app's own declaration that the surface closes the popover, so `popupMarkerSurface` lets
/// `dismiss` take the last actionable element of that window. A consent prompt can never carry
/// that marker.
enum RunnerAlertButtonChoice {
  enum Choice: Equatable {
    case chosen(Int)
    /// No button ranks for the action, or no button carries the requested label.
    case unrecognized
    /// Two or more buttons rank equally, or carry the requested label.
    case ambiguous

    var index: Int? {
      if case .chosen(let index) = self { return index }
      return nil
    }
  }

  private static let acceptPreferences = compiled([
    "^allow while using (?:the )?app$", "^while using the app$", "^allow all$",
    "^always allow$", "^allow all the time$", "^allow notifications$", "^allow$",
    "^ok$", "^yes$", "^continue$", "^save$", "^confirm", "^turn on$",
    "^open settings$", "^done$", "^open$", "^allow once$", "^only this time$"
  ])
  private static let dismissPreferences = compiled([
    "^cancel$", "^deny$", "^don.?t allow$", "^not now$", "^no$", "^dismiss$",
    "^close$", "^close app$", "^later$", "^skip$", "^ask app not to track$", "^keep browsing$"
  ])

  static func choice(for labels: [String], action: String, popupMarkerSurface: Bool = false) -> Choice {
    let preferences = action == "accept" ? acceptPreferences : dismissPreferences
    for pattern in preferences {
      let matchingIndices = labels.indices.filter { matches(labels[$0], pattern: pattern) }
      if matchingIndices.count > 1 { return .ambiguous }
      if let index = matchingIndices.first { return .chosen(index) }
    }
    if action != "accept" && popupMarkerSurface, let last = labels.indices.last { return .chosen(last) }
    return .unrecognized
  }

  /// The one button whose label is exactly `label`, ignoring only surrounding whitespace.
  static func choice(for labels: [String], label: String) -> Choice {
    let wanted = label.trimmingCharacters(in: .whitespacesAndNewlines)
    let matchingIndices = labels.indices.filter { labels[$0].trimmingCharacters(in: .whitespacesAndNewlines) == wanted }
    guard let index = matchingIndices.first else { return .unrecognized }
    return matchingIndices.count == 1 ? .chosen(index) : .ambiguous
  }

  private static func compiled(_ patterns: [String]) -> [NSRegularExpression] {
    patterns.map { try! NSRegularExpression(pattern: $0, options: .caseInsensitive) }
  }

  private static func matches(_ label: String, pattern: NSRegularExpression) -> Bool {
    let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
    return pattern.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) != nil
  }
}
