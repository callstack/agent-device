import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
private struct AlertButtonChoiceFixture: Decodable {
  let name: String
  let labels: [String]
  let action: String
  let expected: Int?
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
        RunnerAlertButtonChoice.choice(for: fixture.labels, action: fixture.action).index,
        fixture.expected, fixture.name
      )
    }
  }

  func testAlertDismissPicksTheTrackingPromptDeclineLabel() {
    // The App Tracking Transparency prompt, as iOS words it in English (#3627).
    XCTAssertEqual(
      RunnerAlertButtonChoice.choice(for: ["Ask App Not to Track", "Allow"], action: "dismiss").index,
      0
    )
    XCTAssertEqual(
      RunnerAlertButtonChoice.choice(for: ["Ask App Not to Track", "Allow"], action: "accept").index,
      1
    )
    // The list entry alone decides this shape: without it neither label is a recognized decline
    // and the choice must refuse rather than guess.
    XCTAssertEqual(
      RunnerAlertButtonChoice.choice(for: ["Ask App Not to Track", "Learn More"], action: "dismiss").index,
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
        RunnerAlertButtonChoice.choice(for: labels, action: "dismiss").index,
        "dismiss must fail without a tap rather than guess through \(labels)"
      )
    }
  }

  func testAlertChoiceRefusesLocalizedPromptsAsUnrecognized() {
    // A localized prompt: no label is claimed by either list, no position identifies the
    // decline, and a guess could authorize (#3627). The caller names the button with --label.
    for labels in [
      ["Demander à l’app de ne pas suivre", "Autoriser le suivi"],
      ["Nicht erlauben", "Erlauben"],
      ["App-Tracking ablehnen", "Erlauben"],
      ["无线局域网与蜂窝网络", "仅限无线局域网", "不允许"]
    ] {
      for action in ["accept", "dismiss"] {
        XCTAssertEqual(RunnerAlertButtonChoice.choice(for: labels, action: action), .unrecognized, "\(action) \(labels)")
      }
    }
  }

  /// Equal ranks and no rank are separate refusals, so the caller can tell a tie from unknown labels.
  func testAlertChoiceTellsAnEqualRankTieFromNoRank() {
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["OK", "OK", "Cancel"], action: "accept"), .ambiguous)
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["Confirm purchase", "Confirm order"], action: "accept"), .ambiguous)
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["Learn More", "Details"], action: "accept"), .unrecognized)
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: [], action: "dismiss"), .unrecognized)
  }

  /// A label names exactly one button, in any language and whatever its rank, ignoring only
  /// surrounding whitespace.
  func testAlertLabelChoiceMatchesExactlyOneButton() {
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["Nicht erlauben", "Erlauben"], label: "Erlauben"), .chosen(1))
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["Ask App Not to Track", "Allow"], label: " Ask App Not to Track "), .chosen(0))
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["Nicht erlauben", "Erlauben"], label: "erlauben"), .unrecognized)
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["Nicht erlauben", "Erlauben"], label: "Erlaub"), .unrecognized)
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: ["OK", "OK"], label: "OK"), .ambiguous)
    XCTAssertEqual(RunnerAlertButtonChoice.choice(for: [], label: "OK"), .unrecognized)
  }

  func testAlertDismissRefusesAPromptWhoseEveryButtonIsAffirmative() {
    for labels in [["Allow"], ["Allow", "OK"], ["Yes", "Continue", "Done"]] {
      XCTAssertNil(
        RunnerAlertButtonChoice.choice(for: labels, action: "dismiss").index,
        "dismiss must fail without a tap rather than authorize through \(labels)"
      )
    }
  }

  /// The known-decline branches stay exact: a listed decline resolves by position first, and
  /// accept takes the label its own list claims even when a decline is present.
  func testAlertDismissStillPicksTheKnownCancelLabelAndAcceptStillTakesOK() {
    XCTAssertEqual(
      RunnerAlertButtonChoice.choice(for: ["Cancel", "OK"], action: "dismiss").index,
      0
    )
    XCTAssertEqual(
      RunnerAlertButtonChoice.choice(for: ["Don’t Allow", "Allow"], action: "dismiss").index,
      0
    )
    XCTAssertEqual(
      RunnerAlertButtonChoice.choice(for: ["Cancel", "OK"], action: "accept").index,
      1
    )
  }

  /// accept never activates a listed decline: alone it is no acceptance, and with a choice it
  /// takes only a label its own list claims.
  func testAlertAcceptKeepsItsGuardsOnTheDeclineLabelsItMustNotTake() {
    // A lone declining button is not an acceptance, and with a choice, accept takes the first
    // label the accept list claims.
    XCTAssertNil(RunnerAlertButtonChoice.choice(for: ["Ask App Not to Track"], action: "accept").index)
    XCTAssertNil(RunnerAlertButtonChoice.choice(for: ["Cancel"], action: "accept").index)
    XCTAssertEqual(
      RunnerAlertButtonChoice.choice(for: ["Not now", "Confirm purchase"], action: "accept").index,
      1
    )
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
extension RunnerTests {
  /// Runs `body` against the decline-choice fixture's resolved alert, then reads which button the
  /// app answered: `Declined`, `Allowed` or `Unanswered`.
  @MainActor
  private func answerDeclineChoiceAlert(
    extraArguments: [String] = [],
    presenting presented: XCUIElement? = nil,
    _ body: @MainActor (RunnerAlert) throws -> Void
  ) throws -> String {
    app.launchArguments = ["--agent-device-alert-decline-choice"] + extraArguments
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    XCTAssertTrue((presented ?? app.alerts.firstMatch).waitForFixtureExistence(timeout: appExistenceTimeout))
    // Resolution is a pure read; a contended hosted simulator can spend far more than the 10 s
    // command timeout on it, so it runs under the sibling fixtures' resolution allowance.
    try body(try requireResolvedAlert(within: RunnerTests.alertResolutionAllowance))
    return app.staticTexts["agent-device-alert-decline-answer"].label
  }

  private var alertTestDeadline: Date { Date().addingTimeInterval(RunnerTests.alertActivationDeadline) }

  /// The reporter's scenario end to end: `alert dismiss` on the App Tracking Transparency prompt,
  /// whose affirmative button is the last one. The command's own report was `dismissed` either
  /// way, so the canary — which button the app actually answered — is the assertion that matters
  /// (#3627).
  @MainActor
  func testAlertDismissAnswersTheTrackingPromptDeclineAndNeverAuthorizes() throws {
    let answer = try answerDeclineChoiceAlert { alert in
      XCTAssertEqual(alert.actions.map(\.label).last, "Allow", "the fixture keeps the affirmative button last")
      let response = try handleAlert(alert, action: "dismiss", deadline: alertTestDeadline)
      XCTAssertTrue(response.ok, String(describing: response.error))
    }
    XCTAssertEqual(answer, "Declined")
  }

  /// A prompt carrying no button the decline list recognizes has no decline to name: `dismiss`
  /// must refuse with the typed code, name the alert and its buttons, and tap nothing (#3627).
  @MainActor
  func testAlertDismissRefusesAnAffirmativeOnlyPromptWithoutActivatingIt() throws {
    let answer = try answerDeclineChoiceAlert(extraArguments: ["--agent-device-alert-affirmative-only"]) { alert in
      let response = try handleAlert(alert, action: "dismiss", deadline: alertTestDeadline)
      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertButtonNotFound)
      XCTAssertEqual(response.error?.alertTitle, "“Runner” Would Like to Track Your Activity")
      XCTAssertEqual(response.error?.alertButtons, ["Allow", "OK"])
      let hint = try XCTUnwrap(response.error?.hint)
      XCTAssertTrue(hint.contains("press the intended button by @ref"), hint)
      XCTAssertFalse(hint.contains("--label"), hint)
      let systemAlert = RunnerAlert(
        root: alert.root, ownerApp: try XCTUnwrap(systemModalHostApp), actions: alert.actions,
        source: .blockingSystemModal, window: nil
      )
      let systemRefusal = alertChoiceRefusal(systemAlert, action: "dismiss", label: nil, ambiguous: false, labels: ["Allow", "OK"])
      XCTAssertTrue(systemRefusal.error?.hint?.contains("alert dismiss --label") == true, String(describing: systemRefusal.error?.hint))
    }
    XCTAssertEqual(answer, "Unanswered")
  }

  @MainActor
  func testAlertDismissRefusesAPopupDialogWithoutActivatingItsOnlyButton() throws {
    guard #available(iOS 26.0, *) else { throw XCTSkip("An iPhone shows a confirmation dialog as a popover from iOS 26") }
    // Passing touches through puts a Cancel of the screen behind beside the popover.
    for passThrough in [[], ["--agent-device-alert-pass-through"]] {
      let answer = try answerDeclineChoiceAlert(
        extraArguments: ["--agent-device-alert-popup-dialog"] + passThrough, presenting: app.buttons["Delete"]
      ) { alert in
        XCTAssertEqual(alert.source, .dismissPopup)
        let response = try handleAlert(alert, action: "dismiss", deadline: alertTestDeadline)
        XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertButtonNotFound)
        XCTAssertEqual(response.error?.alertButtons, ["Delete"])
        let hint = try XCTUnwrap(response.error?.hint)
        XCTAssertTrue(hint.contains("take a screenshot and press an empty point outside the popup"), hint)
        XCTAssertFalse(hint.contains("dismiss popup"), hint)
        XCTAssertFalse(hint.contains("--label"), hint)
      }
      XCTAssertEqual(answer, "Unanswered")
    }
  }

  /// A popup shares its window with the screen behind it, and every live read costs as much as that
  /// whole screen. The number of reads must not follow the rows, and the runner must stay free for a
  /// second read (#2905).
  @MainActor
  func testAlertGetReadsAPopupOverATableInAFixedNumberOfReads() throws {
    guard #available(iOS 26.0, *) else { throw XCTSkip("An iPhone shows a confirmation dialog as a popover from iOS 26") }
    for (popup, items) in [("--agent-device-alert-popup-dialog", ["Delete"]), ("--agent-device-alert-half-sheet", ["Delete", "Cancel"])] {
      let reads = try ["40", "400"].flatMap { rows in
        var reads: [Int] = []
        _ = try answerDeclineChoiceAlert(
          extraArguments: [popup, "-agent-device-long-table", rows], presenting: app.buttons["Delete"]
        ) { alert in
          XCTAssertEqual(alert.source, .dismissPopup, popup)
          XCTAssertEqual(app.cells.count, Int(rows), "XCTest sees every row behind the popup")
          for read in 1...2 {
            modalReadCountForTesting = 0
            let response = try execute(command: runnerCommandFixture(
              #"{"command":"alert","commandId":"\#(popup)-\#(rows)-\#(read)","action":"get","timeoutMs":25000}"#
            ))
            reads.append(modalReadCountForTesting)
            XCTAssertEqual(response.data?.message, "Delete this draft?", "\(popup) \(String(describing: response.error))")
            XCTAssertEqual(response.data?.items, items, popup)
          }
        }
        return reads
      }
      XCTAssertEqual(Set(reads).count, 1, "\(popup): reads at 40 and 400 rows, twice each: \(reads)")
    }
  }

  /// Each row behind the sheet also has a "Cancel". The button the app answers proves that the choice,
  /// made from the snapshot, reached the live button, and the rows must not add reads.
  @MainActor
  func testAlertDismissPressesTheCancelOfAHalfHeightSheetInAFixedNumberOfReads() throws {
    let reads = try ["40", "400"].map { rows in
      var reads = 0
      let answer = try answerDeclineChoiceAlert(
        extraArguments: ["--agent-device-alert-half-sheet", "-agent-device-long-table", rows],
        presenting: app.staticTexts["Delete this draft?"]
      ) { alert in
        XCTAssertEqual(alert.source, .dismissPopup)
        let twins = app.buttons.matching(NSPredicate(format: "label == %@", "Cancel")).count
        XCTAssertEqual(twins, Int(rows)! + 1, "XCTest sees the button of every row")
        modalReadCountForTesting = 0
        let response = try handleAlert(alert, action: "dismiss", deadline: alertTestDeadline)
        reads = modalReadCountForTesting
        XCTAssertTrue(response.ok, String(describing: response.error))
        guard case .absent = resolveAlert(app: app, deadline: alertTestDeadline) else {
          return XCTFail("the sheet must be gone")
        }
      }
      XCTAssertEqual(answer, "Cancel", "\(rows) rows")
      return reads
    }
    XCTAssertEqual(Set(reads).count, 1, "reads at 40 and 400 rows: \(reads)")
  }

  /// The dialog in front has no dismiss region, and the sheet behind it has one.
  @MainActor
  func testAlertGetReadsTheDialogInFrontOfASheet() throws {
    _ = try answerDeclineChoiceAlert(
      extraArguments: ["--agent-device-alert-front-dialog"], presenting: app.buttons["Keep"]
    ) { alert in
      let response = try handleAlert(alert, action: "get", deadline: alertTestDeadline)
      XCTAssertEqual(response.data?.message, "Discard changes?")
      XCTAssertEqual(response.data?.items, ["Discard", "Keep"])
    }
  }

  /// An accept limited to the launch confirmation reads the alert it would tap. An app alert is never
  /// that confirmation, even with an affirmative button, so the accept taps nothing.
  @MainActor
  func testLaunchConfirmationAcceptRefusesAnAppAlertWithoutActivatingIt() throws {
    let answer = try answerDeclineChoiceAlert { alert in
      let response = try handleAlert(
        alert, action: "accept", deadline: alertTestDeadline, launchConfirmationOnly: true
      )
      XCTAssertFalse(response.ok)
      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertNotLaunchConfirmation)
    }
    XCTAssertEqual(answer, "Unanswered")
  }

  /// A label takes the named button whatever the action ranks: `accept` with the decline's label
  /// answers the decline, which the app's own canary confirms.
  @MainActor
  func testAlertLabelActivatesTheNamedButtonWhateverItRanks() throws {
    let answer = try answerDeclineChoiceAlert { alert in
      let response = try handleAlert(alert, action: "accept", label: "Ask App Not to Track", deadline: alertTestDeadline)
      XCTAssertTrue(response.ok, String(describing: response.error))
    }
    XCTAssertEqual(answer, "Declined")
  }

  /// A label no enabled button carries refuses with the alert's buttons and taps nothing.
  @MainActor
  func testAlertLabelThatNoButtonCarriesRefusesWithoutActivating() throws {
    let answer = try answerDeclineChoiceAlert { alert in
      let response = try handleAlert(alert, action: "dismiss", label: "Nicht erlauben", deadline: alertTestDeadline)
      XCTAssertEqual(response.error?.code, RunnerWireErrorCode.alertButtonNotFound)
      XCTAssertEqual(response.error?.alertButtons, ["Ask App Not to Track", "Allow"])
    }
    XCTAssertEqual(answer, "Unanswered")
  }

  /// The labeled route spends one reported read per check (#5793): the acquisition and the final
  /// selection check each answer every button fact from one snapshot read, and the per-attribute
  /// queries they replaced cost a host round trip each and spent the command's whole budget on a
  /// busy phone. The seam wraps the production snapshot read, so one counted read is one
  /// production snapshot call; the bound does not grow with the button count, and the reporter's
  /// canary proves the labeled accept through it still activates the named button and nothing
  /// else.
  @MainActor
  func testLabeledAlertChoiceAcquiresTheButtonsInOneRead() throws {
    let answer = try answerDeclineChoiceAlert { alert in
      var reportedReads = 0
      alertButtonReportsForTesting = { scope, deadline in
        reportedReads += 1
        return try self.snapshotAlertButtonReports(in: scope, deadline: deadline)
      }
      defer { alertButtonReportsForTesting = nil }
      let response = try handleAlert(alert, action: "accept", label: "Allow", deadline: alertTestDeadline)
      XCTAssertTrue(response.ok, String(describing: response.error))
      XCTAssertEqual(
        reportedReads, 2,
        "the acquisition and the final selection check must each answer their button facts from one reported read"
      )
    }
    XCTAssertEqual(answer, "Authorized", "the named button is the one the app answers")
  }

  /// A labeled accept that cannot settle on the named button fails with `expectedCode` and
  /// activates nothing; `fault` arranges the failure, and the labeled-acquisition seams are
  /// cleared whatever happens.
  @MainActor
  private func assertLabeledAlertRefusal(
    expectedCode: String, _ fault: @MainActor (RunnerAlert) throws -> Void
  ) throws {
    let answer = try answerDeclineChoiceAlert { alert in
      try fault(alert)
      defer {
        alertButtonReportsForTesting = nil
        alertButtonHittabilityProbeOverrideForTesting = nil
        alertButtonCandidateReadForTesting = nil
      }
      let response = try handleAlert(alert, action: "accept", label: "Allow", deadline: alertTestDeadline)
      XCTAssertFalse(response.ok)
      XCTAssertEqual(response.error?.code, expectedCode)
    }
    XCTAssertEqual(answer, "Unanswered")
  }

  /// A reported read that fails fails the acquisition like any modal read: the choice is never
  /// made from a partial report, and nothing is activated.
  @MainActor
  func testLabeledAlertChoiceFailsTheAcquisitionWhenTheReportedReadFails() throws {
    try assertLabeledAlertRefusal(expectedCode: RunnerWireErrorCode.alertUnresolved) { _ in
      alertButtonReportsForTesting = { _, _ in throw ModalReadFailure.queryFailed }
    }
  }

  /// A handle that no longer presents at the frame the report named — a same-label replacement
  /// that moved between the report and the query — is a target that changed before the tap: it
  /// reports `ALERT_BUTTON_NOT_FOUND`, the same refusal activation gives, and activates nothing.
  @MainActor
  func testLabeledAlertChoiceFailsWhenTheHandleMovedFromTheAcquiredFrame() throws {
    try assertLabeledAlertRefusal(expectedCode: RunnerWireErrorCode.alertButtonNotFound) { alert in
      let allow = try XCTUnwrap(alert.actions.first { $0.label == "Allow" })
      let frame = allow.frame
      alertButtonReportsForTesting = { _, _ in
        ReportedAlertButtons(
          reports: [AlertButtonReport(
            label: "Allow",
            frame: CGRect(x: frame.origin.x, y: frame.origin.y + 100, width: frame.width, height: frame.height),
            isEnabled: true
          )],
          presentation: nil
        )
      }
    }
  }

  /// A target that moves after acquisition — during the hittable wait — must not be activated:
  /// the handoff taps and matches the frame the report named, not the frame the handle reads
  /// later. Rotating the device re-lays out the alert; the probe override waits for the moved
  /// frame to settle, so the handoff runs against a target that stably moved after the report.
  /// The defer restores portrait even if the handoff throws.
  @MainActor
  func testLabeledAlertChoiceDoesNotActivateATargetThatMovedDuringTheWait() throws {
    defer { XCUIDevice.shared.orientation = .portrait }
    try assertLabeledAlertRefusal(expectedCode: RunnerWireErrorCode.alertButtonNotFound) { alert in
      let allow = try XCTUnwrap(alert.actions.first { $0.label == "Allow" })
      let acquiredFrame = allow.frame
      alertButtonHittabilityProbeOverrideForTesting = { _ in
        XCUIDevice.shared.orientation = .landscapeLeft
        let settled = Date().addingTimeInterval(5)
        var last = acquiredFrame
        var stableReads = 0
        while Date() < settled {
          Thread.sleep(forTimeInterval: 0.1)
          let current = allow.frame
          if current == last {
            stableReads += 1
            if stableReads >= 2, current != acquiredFrame { break }
          } else {
            stableReads = 0
            last = current
          }
        }
        return true
      }
    }
  }

  /// A candidate identity read that lands past the deadline fails the acquisition as the deadline
  /// it is — never as a mismatch or an unresolved read — and activates nothing. The seam injects
  /// the failure at the candidate read itself, the exact seam a swallowed read would hide.
  @MainActor
  func testLabeledAlertChoiceReportsTheDeadlineWhenACandidateReadOvershoots() throws {
    var candidateReads = 0
    try assertLabeledAlertRefusal(expectedCode: RunnerPassThroughErrorCode.alertDeadlineExceeded) { _ in
      alertButtonCandidateReadForTesting = { _, _, _ in
        candidateReads += 1
        throw ModalReadFailure.deadlineExceeded
      }
    }
    XCTAssertEqual(candidateReads, 1, "the deadline must come from the candidate read itself")
  }

  /// A final selection check whose own snapshot read runs past the deadline reports the deadline,
  /// not "changed before tap": the check's read spends the command's budget, and a spent budget is
  /// the deadline the command ran out of, disclosed before any dispatch. (#5798)
  @MainActor
  func testLabeledAlertReportsTheDeadlineWhenTheFinalSelectionCheckOvershoots() throws {
    app.launchArguments = ["--agent-device-alert-decline-choice"]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertTrue(app.alerts.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    let alert = try requireResolvedAlert(within: RunnerTests.alertResolutionAllowance)
    let liveFrame = try XCTUnwrap(alert.actions.first { $0.label == "Allow" }).frame
    var reportedReads = 0
    alertButtonReportsForTesting = { _, readDeadline in
      reportedReads += 1
      guard reportedReads == 1 else {
        // The final check's own read overshoots the command's budget: it spends the deadline and
        // reports the deadline like any read that spent it.
        Thread.sleep(until: readDeadline)
        throw ModalReadFailure.deadlineExceeded
      }
      return ReportedAlertButtons(
        reports: [AlertButtonReport(label: "Allow", frame: liveFrame, isEnabled: true)],
        presentation: nil
      )
    }
    defer { alertButtonReportsForTesting = nil }
    let response = try handleAlert(
      alert, action: "accept", label: "Allow", deadline: Date().addingTimeInterval(3)
    )
    XCTAssertFalse(response.ok)
    XCTAssertEqual(response.error?.code, RunnerPassThroughErrorCode.alertDeadlineExceeded)
    XCTAssertEqual(reportedReads, 2, "the deadline must come from the final check's own read")
  }

  /// A placed modal host window's origin translates the reported frames into the screen's space
  /// exactly once (#5798). The alert carries the window's screen frame from placement, and the
  /// report names the live frames minus that origin, so both the acquisition and the final
  /// selection check translate the reported frames back to the live frames: the enabled
  /// same-frame match holds end to end and the accept activates the named button. A translation
  /// that is swallowed, applied twice, or measured against the wrong origin breaks the match.
  @MainActor
  func testLabeledAlertChoiceTranslatesAPlacedWindowOffsetExactlyOnce() throws {
    let answer = try answerDeclineChoiceAlert { alert in
      let allow = try XCTUnwrap(alert.actions.first { $0.label == "Allow" })
      let liveFrame = allow.frame
      let offset = CGSize(width: 100, height: 200)
      let placedAlert = RunnerAlert(
        root: alert.root, ownerApp: alert.ownerApp, actions: alert.actions,
        source: alert.source, window: alert.window,
        windowFrame: CGRect(origin: .zero, size: CGSize(width: 400, height: 800))
          .offsetBy(dx: offset.width, dy: offset.height)
      )
      let presentation = AlertSurfacePresentation(
        title: "A placed prompt", content: ["A placed body"],
        buttons: ["Ask App Not to Track", "Allow"]
      )
      alertButtonReportsForTesting = { _, _ in
        ReportedAlertButtons(
          reports: [
            AlertButtonReport(
              label: "Ask App Not to Track",
              frame: liveFrame.offsetBy(dx: -offset.width - 500, dy: -offset.height),
              isEnabled: true
            ),
            AlertButtonReport(
              label: "Allow",
              frame: liveFrame.offsetBy(dx: -offset.width, dy: -offset.height),
              isEnabled: true
            ),
          ],
          presentation: presentation
        )
      }
      defer { alertButtonReportsForTesting = nil }
      guard case .labeledButton(_, let label, let acquired, _) = try chooseAlertButton(
        placedAlert, action: "accept", label: "Allow", deadline: alertTestDeadline
      ) else {
        return XCTFail("the placed window's offset is applied and the target still matches")
      }
      XCTAssertEqual(label, "Allow")
      XCTAssertEqual(acquired, liveFrame, "the reported frame is translated back to the live screen frame exactly once")
      let response = try handleAlert(
        placedAlert, action: "accept", label: "Allow", deadline: alertTestDeadline
      )
      XCTAssertTrue(response.ok, String(describing: response.error))
    }
    XCTAssertEqual(answer, "Authorized", "the final check's own translation still matches the acquired frame")
  }

  /// A replacement prompt standing where the acquisition left it must be refused before the tap:
  /// the acquisition's snapshot presented one prompt, and by the final check the world presents a
  /// different one at the same enabled button position. The handoff measures the final read
  /// against the acquisition snapshot's presentation — the same snapshot as the button facts —
  /// not against a re-read of the current prompt, so a changed prompt cannot re-baseline itself
  /// into the tap. (#5798)
  @MainActor
  func testLabeledAlertChoiceRefusesAReplacementPromptWithTheSameButton() throws {
    try assertLabeledAlertRefusal(expectedCode: RunnerWireErrorCode.alertButtonNotFound) { alert in
      let allow = try XCTUnwrap(alert.actions.first { $0.label == "Allow" })
      let liveFrame = allow.frame
      // What the screen's prompt presents at the final check's read: the seam replaces the
      // snapshot read, so the check's world is the seam's, not the fixture's stillness.
      let settledPresentation = captureAlertPresentation(alert.root)
      var reportedReads = 0
      alertButtonReportsForTesting = { _, _ in
        reportedReads += 1
        return ReportedAlertButtons(
          reports: [
            AlertButtonReport(
              label: "Ask App Not to Track",
              frame: liveFrame.offsetBy(dx: -500, dy: 0),
              isEnabled: true
            ),
            AlertButtonReport(label: "Allow", frame: liveFrame, isEnabled: true),
          ],
          // The acquisition presented a different prompt than the one the final check reads.
          presentation: reportedReads == 1
            ? AlertSurfacePresentation(
              title: "A different prompt",
              content: ["A different body"],
              buttons: ["Ask App Not to Track", "Allow"]
            )
            : settledPresentation
        )
      }
    }
  }

  /// A disabled button sharing the chosen label must not block the enabled button: the query
  /// answers both handles, and the acquisition resolves the enabled one the report named.
  @MainActor
  func testLabeledAlertChoiceResolvesPastADisabledSameLabelTwin() throws {
    app.launchArguments = ["--agent-device-alert-duplicate-label"]
    app.launch()
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertTrue(app.alerts.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    let alert = try requireResolvedAlert(within: RunnerTests.alertResolutionAllowance)
    guard case .labeledButton(let button, let label, let frame, _) = try chooseAlertButton(
      alert, action: "accept", label: "OK", deadline: alertTestDeadline
    ) else { return XCTFail("the label chooses the enabled button") }
    XCTAssertEqual(label, "OK")
    XCTAssertTrue(button.isEnabled, "the enabled same-label button must win over a disabled twin")
    XCTAssertEqual(frame, button.frame, "the selection carries the frame the report presented")
  }

  /// A label addresses SpringBoard's system alert only, so the app's own alert under it is no target.
  @MainActor
  func testAlertLabelNeverResolvesTheAppsOwnAlert() throws {
    let answer = try answerDeclineChoiceAlert { _ in
      guard case .absent = resolveSystemAlert(deadline: alertTestDeadline) else {
        return XCTFail("the app's own alert is not a system alert")
      }
    }
    XCTAssertEqual(answer, "Unanswered")
  }
}
#endif
