import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
  private static let launchConfirmationWordings = [
    RunnerLaunchConfirmationPrompt.Wording(titleFormat: "Open in “%@”?", open: "Open", cancel: "Cancel"),
    RunnerLaunchConfirmationPrompt.Wording(titleFormat: "Ouvrir dans «\u{00A0}%@\u{00A0}»\u{00A0}?", open: "Ouvrir", cancel: "Annuler"),
    RunnerLaunchConfirmationPrompt.Wording(titleFormat: "“%@”で開きますか?", open: "開く", cancel: "キャンセル")
  ]

  /// The confirmation is recognized in each language its wordings carry, and only as a whole: the
  /// title, and both buttons of that one language.
  func testLaunchConfirmationIsRecognizedInEveryWordingLanguage() {
    let prompt = RunnerLaunchConfirmationPrompt(wordings: Self.launchConfirmationWordings)
    XCTAssertTrue(prompt.recognizes(title: "Open in “Test App”?", buttons: ["Cancel", "Open"]))
    XCTAssertTrue(prompt.recognizes(title: "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?", buttons: ["Annuler", "Ouvrir"]))
    XCTAssertTrue(prompt.recognizes(title: "“テスト”で開きますか?", buttons: ["キャンセル", "開く"]))
  }

  /// The closest negatives: an English prompt of another wording, a prompt with a foreign button,
  /// buttons from two languages, and a title that only starts like the confirmation.
  func testLaunchConfirmationRefusesAlertsThatOnlyResembleIt() {
    let prompt = RunnerLaunchConfirmationPrompt(wordings: Self.launchConfirmationWordings)
    XCTAssertFalse(prompt.recognizes(title: "“Test App” Would Like to Send You Notifications", buttons: ["Don’t Allow", "Allow"]))
    XCTAssertFalse(prompt.recognizes(title: "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?", buttons: ["Annuler", "Autoriser"]))
    XCTAssertFalse(prompt.recognizes(title: "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?", buttons: ["Cancel", "Ouvrir"]))
    XCTAssertFalse(prompt.recognizes(title: "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?", buttons: ["Annuler", "Ouvrir", "Plus tard"]))
    XCTAssertFalse(prompt.recognizes(title: "Open in “Test App”? Really", buttons: ["Cancel", "Open"]))
    XCTAssertFalse(RunnerLaunchConfirmationPrompt.unavailable.recognizes(title: "Open in “Test App”?", buttons: ["Cancel", "Open"]))
  }

  /// The confirmation names its open button, which `open --launch-url` presses by label; an alert
  /// that is not the confirmation names none.
  func testLaunchConfirmationNamesItsOpenAndCancelButtons() {
    let prompt = RunnerLaunchConfirmationPrompt(wordings: Self.launchConfirmationWordings)
    let title = "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?"
    XCTAssertEqual(prompt.openLabel(title: title, buttons: [" Ouvrir ", "Annuler"]), "Ouvrir")
    XCTAssertNil(prompt.openLabel(title: title, buttons: ["Annuler", "Autoriser"]))
    XCTAssertNil(prompt.openLabel(title: "Autoriser «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?", buttons: ["Annuler", "Ouvrir"]))
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
  /// The marking rule the host lane proves without a screen: only the platform's own system-modal
  /// host's blocking modal is the launch confirmation, and only that prompt's wording names the
  /// open button. The fixtures are the #4653 report's tvOS confirmation (French, as observed on
  /// the tvOS Simulator) and the ATT alert whose title only resembles a confirmation.
  func testOnlyTheSystemModalHostsOwnConfirmationIsMarked() {
    let prompt = RunnerLaunchConfirmationPrompt(wordings: [
      .init(titleFormat: "Ouvrir dans «\u{00A0}%@\u{00A0}»\u{00A0}?", open: "Ouvrir", cancel: "Annuler")
    ])
    let title = "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?"
    let items = ["Annuler", "Ouvrir"]
    XCTAssertEqual(
      RunnerTests.launchConfirmationOpenLabel(
        source: .blockingSystemModal, ownerIsSystemModalHost: true, prompt: prompt, title: title, items: items
      ),
      "Ouvrir"
    )
    XCTAssertNil(
      RunnerTests.launchConfirmationOpenLabel(
        source: .blockingSystemModal, ownerIsSystemModalHost: false, prompt: prompt, title: title, items: items
      ),
      "an app's own alert with the same wording is not the confirmation"
    )
    XCTAssertNil(
      RunnerTests.launchConfirmationOpenLabel(
        source: .appAlert, ownerIsSystemModalHost: true, prompt: prompt, title: title, items: items
      ),
      "the host's app-sourced alert is not the confirmation"
    )
    XCTAssertNil(
      RunnerTests.launchConfirmationOpenLabel(
        source: .blockingSystemModal,
        ownerIsSystemModalHost: true,
        prompt: prompt,
        title: "Allow \"Model RN\" to Track Your Activity?",
        items: ["Ask App Not to Track", "Allow"]
      ),
      "a permission prompt is not the confirmation"
    )
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS) && targetEnvironment(simulator)
extension RunnerTests {
  /// The OS's own SchemeApproval strings supply the wording: a French or Japanese device reads the
  /// confirmation and names its open button, while unlabeled `accept` and `dismiss` still refuse it.
  func testSystemStringsRecognizeAndAnswerTheLocalizedLaunchConfirmation() {
    let prompt = RunnerLaunchConfirmationPrompt.fromSystemStrings(languages: ["fr-FR", "ja-JP", "fi-FI"])

    let french = "Ouvrir dans «\u{00A0}Modèle RN\u{00A0}»\u{00A0}?"
    XCTAssertTrue(prompt.recognizes(title: french, buttons: ["Annuler", "Ouvrir"]))
    XCTAssertEqual(prompt.openLabel(title: french, buttons: ["Annuler", "Ouvrir"]), "Ouvrir")
    for action in ["accept", "dismiss"] {
      XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["Annuler", "Ouvrir"], action: action), .unrecognized, action)
    }

    XCTAssertEqual(prompt.openLabel(title: "“テスト”で開きますか?", buttons: ["キャンセル", "開く"]), "開く")
    XCTAssertEqual(prompt.openLabel(title: "Avataanko Testi-apissa?", buttons: ["Kumoa", "Avaa"]), "Avaa")

    XCTAssertFalse(prompt.recognizes(title: "Öffnen in „Test“?", buttons: ["Abbrechen", "Öffnen"]), "German is not preferred")
  }

  /// English stays recognized on an English device, and the English labels still answer it.
  func testSystemStringsStillRecognizeTheEnglishLaunchConfirmation() {
    let prompt = RunnerLaunchConfirmationPrompt.fromSystemStrings(languages: ["en-US"])
    XCTAssertTrue(prompt.recognizes(title: "Open in “Test App”?", buttons: ["Cancel", "Open"]))
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["Cancel", "Open"], action: "accept"), .chosen(1))
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
extension RunnerTests {
  /// A wording with no app-name placeholder would match a title with no app name, and a positional
  /// placeholder still marks the app-name slot.
  func testLaunchConfirmationWordingNeedsAnAppNameSlot() {
    let withoutSlot = RunnerLaunchConfirmationPrompt(wordings: [
      .init(titleFormat: "Open in the app?", open: "Open", cancel: "Cancel")
    ])
    XCTAssertFalse(withoutSlot.recognizes(title: "Open in the app?", buttons: ["Cancel", "Open"]))

    let positional = RunnerLaunchConfirmationPrompt(wordings: [
      .init(titleFormat: "Open in “%1$@”?", open: "Open", cancel: "Cancel")
    ])
    XCTAssertTrue(positional.recognizes(title: "Open in “Test App”?", buttons: ["Cancel", "Open"]))
  }

  /// Apple's bracketed object format, as Finnish words the title, marks the app-name slot too,
  /// also beside a position.
  func testLaunchConfirmationWordingAcceptsBracketedObjectFormats() {
    let finnish = RunnerLaunchConfirmationPrompt(wordings: [
      .init(titleFormat: "Avataanko %[tt]@-apissa?", open: "Avaa", cancel: "Peruuta")
    ])
    XCTAssertTrue(finnish.recognizes(title: "Avataanko Agent Device Tester-apissa?", buttons: ["Peruuta", "Avaa"]))
    XCTAssertFalse(finnish.recognizes(title: "Avataanko -apissa?", buttons: ["Peruuta", "Avaa"]))

    let positional = RunnerLaunchConfirmationPrompt(wordings: [
      .init(titleFormat: "Avataanko %1$[tt]@-apissa?", open: "Avaa", cancel: "Peruuta")
    ])
    XCTAssertTrue(positional.recognizes(title: "Avataanko Testi-apissa?", buttons: ["Peruuta", "Avaa"]))
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS) && targetEnvironment(simulator)
extension RunnerTests {
  /// Every `SchemeApproval` localization the simulated OS installs yields a matcher that
  /// recognizes its own rendered title with its own buttons, so the next format variant fails here.
  func testEveryInstalledSchemeApprovalWordingBecomesAMatcher() throws {
    let bundle = try XCTUnwrap(RunnerLaunchConfirmationPrompt.schemeApprovalBundle())
    let localizations = bundle.localizations.filter {
      $0 != "en" && $0 != "Base"
        && bundle.url(forResource: RunnerLaunchConfirmationPrompt.schemeApprovalTable.table, withExtension: "strings", subdirectory: nil, localization: $0) != nil
    }
    XCTAssertGreaterThan(localizations.count, 10, "the runtime installs many SchemeApproval localizations")
    for localization in localizations {
      let wording = try XCTUnwrap(
        RunnerLaunchConfirmationPrompt.schemeApprovalWording(in: bundle, localization: localization), localization
      )
      let title = wording.renderedTitle(appName: "Test App")
      XCTAssertNotEqual(title, wording.titleFormat, "\(localization): the title format has an app-name slot the matcher knows")
      let prompt = RunnerLaunchConfirmationPrompt.fromSystemStrings(languages: [localization])
      XCTAssertTrue(
        prompt.recognizes(title: title, buttons: [wording.cancel, wording.open]),
        "\(localization): \(wording.titleFormat)"
      )
    }
  }

  /// An app alert can carry the exact wording and buttons, and `open` accepts a marked alert, so
  /// only the system-modal host's own blocking modal is marked.
  func testOnlyTheSystemModalHostsBlockingModalIsMarkedAsTheLaunchConfirmation() throws {
    let title = "Open in “Test App”?"
    let items = ["Cancel", "Open"]
    let hostApp = try XCTUnwrap(systemModalHostApp)
    let foreign = XCUIApplication(bundleIdentifier: "com.example.app")
    func alert(owner: XCUIApplication, source: AlertSurfaceSource) -> RunnerAlert {
      RunnerAlert(root: owner, ownerApp: owner, actions: [], source: source, window: nil)
    }
    XCTAssertTrue(launchConfirmationOpenLabel(alert(owner: hostApp, source: .blockingSystemModal), title: title, items: items) == "Open")
    XCTAssertNil(launchConfirmationOpenLabel(alert(owner: foreign, source: .appAlert), title: title, items: items))
    XCTAssertNil(launchConfirmationOpenLabel(alert(owner: foreign, source: .blockingSystemModal), title: title, items: items))
    XCTAssertNil(launchConfirmationOpenLabel(alert(owner: hostApp, source: .appAlert), title: title, items: items))
    XCTAssertNil(
      launchConfirmationOpenLabel(alert(owner: hostApp, source: .blockingSystemModal), title: "Allow Test App?", items: items)
    )
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && targetEnvironment(simulator)
extension RunnerTests {
  /// The SchemeApproval lookup the launch confirmation runs on a simulator is safe with or
  /// without the simulated runtime's table (#4653 gave the tvOS path no coverage; no CI lane runs
  /// a tvOS bundle yet, so this contract runs wherever a simulator does): when the runtime
  /// installs the table, the prompt recognizes the wording the table renders — a localization
  /// beyond English included when one is installed — and when it does not, the prompt recognizes
  /// nothing and the confirmation stays an unrecognized alert. It never fails the session over a
  /// resource the runtime does not ship.
  func testSchemeApprovalLookupIsSafeWithOrWithoutTheRuntimeTable() {
    let prompt = RunnerLaunchConfirmationPrompt.fromSystemStrings(languages: Locale.preferredLanguages)
    guard let bundle = RunnerLaunchConfirmationPrompt.schemeApprovalBundle(),
      let english = RunnerLaunchConfirmationPrompt.schemeApprovalWording(in: bundle, localization: "en")
    else {
      XCTAssertFalse(prompt.recognizes(title: "Open in “Test App”?", buttons: ["Cancel", "Open"]))
      XCTAssertNil(prompt.openLabel(title: "Open in “Test App”?", buttons: ["Cancel", "Open"]))
      return
    }
    let englishTitle = english.renderedTitle(appName: "Test App")
    XCTAssertTrue(prompt.recognizes(title: englishTitle, buttons: [english.cancel, english.open]))
    XCTAssertEqual(prompt.openLabel(title: englishTitle, buttons: [english.cancel, english.open]), english.open)
    for localization in bundle.localizations.prefix(8) where localization != "en" {
      guard let wording = RunnerLaunchConfirmationPrompt.schemeApprovalWording(in: bundle, localization: localization)
      else { continue }
      let language = RunnerLaunchConfirmationPrompt.fromSystemStrings(languages: [localization])
      let title = wording.renderedTitle(appName: "Test App")
      XCTAssertTrue(
        language.recognizes(title: title, buttons: [wording.cancel, wording.open]),
        "\(localization): the installed wording is recognized"
      )
      XCTAssertEqual(
        language.openLabel(title: title, buttons: [wording.cancel, wording.open]), wording.open,
        "\(localization): the open button is named"
      )
    }
  }
}
#endif
