import Foundation

/// The shell's `Open in “<App>”?` launch confirmation, recognized by the OS's own wording of its
/// title and its two buttons. A prompt counts only when both buttons are exactly the open and
/// cancel labels of one language, so an app alert that happens to start the same way is not it.
/// SpringBoard presents it on iOS. On a tvOS Simulator the same wording was observed over a held
/// launch (#4653); which shell presents it there is inferred, not verified.
struct RunnerLaunchConfirmationPrompt {
  /// One language's wording, as the shell's `SchemeApproval` strings give it.
  struct Wording {
    let titleFormat: String
    let open: String
    let cancel: String

    /// The wording's title with its app-name slot rendered as `appName`: the concrete title the
    /// prompt shows, for a reader that needs the string and not the matcher.
    func renderedTitle(appName: String) -> String {
      RunnerLaunchConfirmationPrompt.appNamePlaceholder.stringByReplacingMatches(
        in: titleFormat, range: NSRange(titleFormat.startIndex..., in: titleFormat), withTemplate: appName
      )
    }
  }

  static let unavailable = RunnerLaunchConfirmationPrompt(wordings: [])

  static let appNamePlaceholder = try! NSRegularExpression(pattern: "%(?:\\d+\\$)?(?:\\[[^\\]]*\\])?@")

  private let wordings: [(title: NSRegularExpression, open: String, cancel: String)]

  /// A wording whose title format has no app-name placeholder is skipped, because its pattern would
  /// match a title with no app name, and so is one whose two buttons read the same. A placeholder is
  /// `%@`, a positional `%1$@`, or Apple's bracketed object format `%[tt]@`, as Finnish words it.
  init(wordings: [Wording]) {
    let placeholder = Self.appNamePlaceholder
    self.wordings = wordings.compactMap { wording in
      let format = wording.titleFormat as NSString
      let slots = placeholder.matches(in: wording.titleFormat, range: NSRange(location: 0, length: format.length))
      guard !slots.isEmpty, Self.normalized(wording.open) != Self.normalized(wording.cancel) else { return nil }
      var pattern = ""
      var from = 0
      for slot in slots {
        pattern += NSRegularExpression.escapedPattern(for: format.substring(with: NSRange(location: from, length: slot.range.location - from)))
        pattern += ".+"
        from = slot.range.location + slot.range.length
      }
      pattern += NSRegularExpression.escapedPattern(for: format.substring(from: from))
      guard let title = try? NSRegularExpression(pattern: "^\(pattern)$") else { return nil }
      return (title, Self.normalized(wording.open), Self.normalized(wording.cancel))
    }
  }

  func recognizes(title: String, buttons: [String]) -> Bool {
    recognizedWording(title: title, buttons: buttons) != nil
  }

  /// The label of the confirmation's open button, or nil when the alert is not the confirmation.
  func openLabel(title: String, buttons: [String]) -> String? {
    recognizedWording(title: title, buttons: buttons)?.open
  }

  private func recognizedWording(title: String, buttons: [String]) -> (title: NSRegularExpression, open: String, cancel: String)? {
    let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let titleRange = NSRange(title.startIndex..., in: title)
    let labels = buttons.map(Self.normalized)
    guard labels.count == 2 else { return nil }
    return wordings.first { wording in
      wording.title.firstMatch(in: title, range: titleRange) != nil
        && Set(labels) == [wording.open, wording.cancel]
    }
  }

  private static func normalized(_ label: String) -> String {
    label.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

#if (os(iOS) || os(tvOS)) && targetEnvironment(simulator)
extension RunnerLaunchConfirmationPrompt {
  /// English and every preferred language, read once from the OS strings. Unreadable strings
  /// recognize nothing, so the prompt stays an unrecognized alert.
  static let system = fromSystemStrings(languages: Locale.preferredLanguages)

  /// The shell's launch confirmation strings in the simulated OS.
  static let schemeApprovalTable = (path: "/System/Library/Frameworks/CoreServices.framework", table: "SchemeApproval")

  /// The SchemeApproval bundle of the simulated OS, or nil when this process does not run on one.
  /// The simulated OS is taken from where this process's Foundation loaded; the simulator process
  /// would otherwise read the host's /System.
  static func schemeApprovalBundle() -> Bundle? {
    let foundationPath = "/System/Library/Frameworks/Foundation.framework"
    guard let foundation = Bundle(identifier: "com.apple.Foundation")?.bundlePath, foundation.hasSuffix(foundationPath)
    else { return nil }
    return Bundle(path: String(foundation.dropLast(foundationPath.count)) + schemeApprovalTable.path)
  }

  /// One installed localization's wording, or nil when that localization does not install all
  /// three keys.
  static func schemeApprovalWording(in bundle: Bundle, localization: String) -> Wording? {
    guard let url = bundle.url(
      forResource: schemeApprovalTable.table, withExtension: "strings", subdirectory: nil, localization: localization
    ),
      let strings = NSDictionary(contentsOf: url) as? [String: String],
      let title = strings["SCHEME_APPROVAL_PROMPT_TITLE_NO_SOURCE"],
      let open = strings["SCHEME_APPROVAL_OPEN_BUTTON"],
      let cancel = strings["SCHEME_APPROVAL_DO_NOT_OPEN_BUTTON"]
    else { return nil }
    return Wording(titleFormat: title, open: open, cancel: cancel)
  }

  static func fromSystemStrings(languages: [String]) -> RunnerLaunchConfirmationPrompt {
    guard let bundle = schemeApprovalBundle() else {
      logUnavailable(source: schemeApprovalTable.path, languages: languages)
      return .unavailable
    }
    let localized = Set(languages.compactMap {
      Bundle.preferredLocalizations(from: bundle.localizations, forPreferences: [$0]).first
    }).subtracting(["en"])
    let wordings = (["en"] + localized.sorted()).compactMap { localization -> Wording? in
      guard let wording = schemeApprovalWording(in: bundle, localization: localization) else {
        logUnavailable(source: "\(schemeApprovalTable.path) \(localization)", languages: languages)
        return nil
      }
      return wording
    }
    return RunnerLaunchConfirmationPrompt(wordings: wordings)
  }

  private static func logUnavailable(source: String, languages: [String]) {
    NSLog(
      "AGENT_DEVICE_RUNNER_SYSTEM_PROMPT_STRINGS_UNAVAILABLE subsystem=launch-confirmation source=%@ languages=%@",
      source, languages.joined(separator: ",")
    )
  }
}
#else
extension RunnerLaunchConfirmationPrompt {
  static let system = unavailable
}
#endif
