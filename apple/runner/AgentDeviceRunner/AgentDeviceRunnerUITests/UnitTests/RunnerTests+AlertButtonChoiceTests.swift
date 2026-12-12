import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
private struct AlertButtonChoiceFixture: Decodable {
  let name: String
  let labels: [String]
  let action: String
  let expected: Int?
  let xctestPopupMarkerExpected: Int?
  let xctestPopupMarker: Bool?
}

extension RunnerTests {
  func testAlertButtonChoicesMatchGoldenFixture() throws {
    let fixtureURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("contracts/fixtures/ios-alert-button-choice.json")
    let fixtures = try JSONDecoder().decode([AlertButtonChoiceFixture].self, from: Data(contentsOf: fixtureURL))
    XCTAssertFalse(fixtures.isEmpty)
    for fixture in fixtures {
      XCTAssertEqual(
        RunnerAlertButtonChoice.buttonIndex(for: fixture.labels, action: fixture.action, vocabulary: .english),
        fixture.expected, fixture.name
      )
      if fixture.xctestPopupMarker == true {
        XCTAssertEqual(
          RunnerAlertButtonChoice.buttonIndex(
            for: fixture.labels, action: fixture.action, popupMarkerSurface: true, vocabulary: .english
          ),
          fixture.xctestPopupMarkerExpected, fixture.name
        )
      }
    }
  }

  func testAlertDismissPicksTheTrackingPromptDeclineLabel() {
    // The App Tracking Transparency prompt, as iOS words it in English (#3627).
    XCTAssertEqual(
      RunnerAlertButtonChoice.buttonIndex(for: ["Ask App Not to Track", "Allow"], action: "dismiss", vocabulary: .english),
      0
    )
    XCTAssertEqual(
      RunnerAlertButtonChoice.buttonIndex(for: ["Ask App Not to Track", "Allow"], action: "accept", vocabulary: .english),
      1
    )
    // The list entry alone decides this shape: without it neither label is a recognized decline
    // and the choice must refuse rather than guess.
    XCTAssertEqual(
      RunnerAlertButtonChoice.buttonIndex(for: ["Ask App Not to Track", "Learn More"], action: "dismiss", vocabulary: .english),
      0
    )
  }

  func testAlertDismissRefusesUnrecognizedDeclineCopyInsteadOfGuessing() {
    // No fallback position is safe: every label-based guess at an unknown decline can land on a
    // localized or reworded affirmative, which is the #3627 failure. Unknown wording is reached
    // by `alert get` plus `snapshot`/`press`, which name the button instead of inferring it.
    for labels in [
      ["Keep my activity private", "Allow"],
      ["Not this time", "Allow Tracking"],
      ["More info", "Allow", "OK"],
      ["Accept all", "OK"],
      ["Agree to Terms", "OK"],
      ["I accept", "OK"],
      ["Accept terms", "Continue"]
    ] {
      XCTAssertNil(
        RunnerAlertButtonChoice.buttonIndex(for: labels, action: "dismiss", vocabulary: .english),
        "dismiss must fail without a tap rather than guess through \(labels)"
      )
    }
  }

  func testAlertDismissRefusesAPromptWhoseLabelsNeitherListRecognizes() {
    // A localized prompt outside the vocabulary: no label is claimed by either list, no
    // position identifies the decline, and a guess could authorize (#3627). Only the OS's own
    // translations in `RunnerAlertLabelVocabulary` make localized labels known.
    XCTAssertNil(
      RunnerAlertButtonChoice.buttonIndex(
        for: ["Demander à l’app de ne pas suivre", "Autoriser le suivi"],
        action: "dismiss", vocabulary: .english
      ),
      "dismiss must fail without a tap rather than guess through a localized prompt"
    )
  }

  func testAlertDismissClosesOnlyAPopupMarkerSurfaceThroughItsLastElement() {
    // The marker is the app's own declaration that the surface closes the popover, so that
    // surface keeps base's close-by-last-element behavior. No consent prompt can carry it, so
    // nothing else gains a positional tap.
    XCTAssertEqual(
      RunnerAlertButtonChoice.buttonIndex(for: ["Close popover"], action: "dismiss", popupMarkerSurface: true, vocabulary: .english),
      0
    )
    XCTAssertEqual(
      RunnerAlertButtonChoice.buttonIndex(
        for: ["Details", "Close popover"], action: "dismiss", popupMarkerSurface: true, vocabulary: .english
      ),
      1
    )
    XCTAssertNil(
      RunnerAlertButtonChoice.buttonIndex(for: ["Close popover"], action: "dismiss", popupMarkerSurface: false, vocabulary: .english),
      "an unlabeled-by-the-list prompt without the marker still refuses"
    )
  }

  func testAlertDismissRefusesAPromptWhoseEveryButtonIsAffirmative() {
    for labels in [["Allow"], ["Allow", "OK"], ["Yes", "Continue", "Done"]] {
      XCTAssertNil(
        RunnerAlertButtonChoice.buttonIndex(for: labels, action: "dismiss", vocabulary: .english),
        "dismiss must fail without a tap rather than authorize through \(labels)"
      )
    }
  }

  /// The known-decline branches stay exact: a listed decline resolves by position first, and
  /// accept takes the label its own list claims even when a decline is present.
  func testAlertDismissStillPicksTheKnownCancelLabelAndAcceptStillTakesOK() {
    XCTAssertEqual(
      RunnerAlertButtonChoice.buttonIndex(for: ["Cancel", "OK"], action: "dismiss", vocabulary: .english),
      0
    )
    XCTAssertEqual(
      RunnerAlertButtonChoice.buttonIndex(for: ["Don’t Allow", "Allow"], action: "dismiss", vocabulary: .english),
      0
    )
    XCTAssertEqual(
      RunnerAlertButtonChoice.buttonIndex(for: ["Cancel", "OK"], action: "accept", vocabulary: .english),
      1
    )
  }

  /// accept never activates a listed decline: alone it is no acceptance, and with a choice it
  /// takes only a label its own list claims.
  func testAlertAcceptKeepsItsGuardsOnTheDeclineLabelsItMustNotTake() {
    // A lone declining button is not an acceptance, and with a choice, accept takes the first
    // label the accept list claims.
    XCTAssertNil(RunnerAlertButtonChoice.buttonIndex(for: ["Ask App Not to Track"], action: "accept", vocabulary: .english))
    XCTAssertNil(RunnerAlertButtonChoice.buttonIndex(for: ["Cancel"], action: "accept", vocabulary: .english))
    XCTAssertEqual(
      RunnerAlertButtonChoice.buttonIndex(for: ["Not now", "Confirm purchase"], action: "accept", vocabulary: .english),
      1
    )
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
extension RunnerTests {
  /// The reporter's scenario end to end: `alert dismiss` on the App Tracking Transparency prompt,
  /// whose affirmative button is the last one. The command's own report was `dismissed` either
  /// way, so the canary — which button the app actually answered — is the assertion that matters
  /// (#3627).
  @MainActor
  func testAlertDismissAnswersTheTrackingPromptDeclineAndNeverAuthorizes() throws {
    app.launchArguments = ["--agent-device-alert-decline-choice"]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    XCTAssertTrue(app.alerts.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    // Resolution is a pure read; a contended hosted simulator can spend far more than the 10 s
    // command timeout on it, so it runs under the sibling fixtures' resolution allowance.
    let alert = try requireResolvedAlert(within: RunnerTests.alertResolutionAllowance)
    XCTAssertEqual(alert.actions.map(\.label).last, "Allow", "the fixture keeps the affirmative button last")

    let response = try handleAlert(
      alert,
      action: "dismiss",
      deadline: Date().addingTimeInterval(RunnerTests.alertActivationDeadline)
    )

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(app.staticTexts["agent-device-alert-decline-answer"].label, "Declined")
  }

  /// A prompt carrying no button the decline list recognizes has no decline to name: `dismiss`
  /// must refuse with the typed code and tap nothing, and the canary proves the prompt stayed
  /// unanswered (#3627).
  @MainActor
  func testAlertDismissRefusesAnAffirmativeOnlyPromptWithoutActivatingIt() throws {
    app.launchArguments = ["--agent-device-alert-decline-choice", "--agent-device-alert-affirmative-only"]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    XCTAssertTrue(app.alerts.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    let alert = try requireResolvedAlert(within: RunnerTests.alertResolutionAllowance)

    let response = try handleAlert(
      alert,
      action: "dismiss",
      deadline: Date().addingTimeInterval(RunnerTests.alertActivationDeadline)
    )

    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, "ALERT_BUTTON_NOT_FOUND")
    XCTAssertEqual(app.staticTexts["agent-device-alert-decline-answer"].label, "Unanswered")
  }

  /// An accept limited to the launch confirmation reads the alert it would tap. An app alert is never
  /// that confirmation, even with an affirmative button, so the accept taps nothing.
  @MainActor
  func testLaunchConfirmationAcceptRefusesAnAppAlertWithoutActivatingIt() throws {
    app.launchArguments = ["--agent-device-alert-decline-choice"]
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    XCTAssertTrue(app.alerts.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    let alert = try requireResolvedAlert(within: RunnerTests.alertResolutionAllowance)

    let response = try handleAlert(
      alert,
      action: "accept",
      deadline: Date().addingTimeInterval(RunnerTests.alertActivationDeadline),
      launchConfirmationOnly: true
    )

    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertNotLaunchConfirmation)
    XCTAssertEqual(app.staticTexts["agent-device-alert-decline-answer"].label, "Unanswered")
  }
}
#endif
