import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
import AgentDeviceSnapshotPresentation
#endif

// The keyboard settle a successful `type` or `fill` makes before it answers ok (#5658). Every
// case drives the production loop through `runTextEntryKeyboardSettle` with recorded keyboard
// frames and a scripted clock, so the frames the loop saw and the window it measured against are
// the test's, not the host's. The command cases drive a whole `type` command through
// `executeTypeCommand` with the settle's read injected, so the regression is pinned at the seam
// the bug lives at: the command's answer, not the settle's loop alone.
extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
#if os(iOS) && targetEnvironment(simulator)
  // MARK: - The settle through a real command

  /// A successful fill whose keyboard is still dropping when typing finishes waits for the
  /// returning keyboard before it answers. The command is real — focus tap, clear, key records,
  /// read-back all run — and only the keyboard-frame read the settle polls is replaced, so the
  /// injected frames are the whole evidence: a fill that answers without settling never polls at
  /// all.
  @MainActor
  func testFillCommandWaitsForTheSettlingKeyboardBeforeItAnswers() throws {
    let field = try launchTextEntryWitness(prefilled: true)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }

    var polls = 0
    textEntryKeyboardSettleReadForTesting = {
      defer { polls += 1 }
      // Include the post-focus baseline so the test is independent of the host keyboard.
      switch polls {
      case 0: return Self.keyboardSettleFrame
      case 1...2: return nil
      case 3: return Self.keyboardSettleMovedFrame
      default: return Self.keyboardSettleFrame
      }
    }
    defer { textEntryKeyboardSettleReadForTesting = nil }

    let response = try executeWitnessEntry(field, text: "settled")

    XCTAssertTrue(response.ok, String(describing: response.error))
    // The returning frame is held for the stabilization window before the command answers, so
    // the poll count is the baseline plus the departure reads plus the hold's polls.
    XCTAssertGreaterThanOrEqual(polls, 12, "expected the settle to hold the returning frame")
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "settled")
    XCTAssertEqual(try textEntryWitnessCounts().rejected, 0)
  }

  /// A successful fill with no keyboard up at all — the hardware-keyboard shape — adds no wait:
  /// the settle's first read settles without a pause, and the command answers at once.
  @MainActor
  func testFillCommandWithNoKeyboardAnswersWithoutPollingPastTheFirstRead() throws {
    let field = try launchTextEntryWitness(prefilled: true)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }

    var polls = 0
    textEntryKeyboardSettleReadForTesting = { polls += 1; return nil }
    defer { textEntryKeyboardSettleReadForTesting = nil }

    let response = try executeWitnessEntry(field, text: "instant")

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(polls, 2, "expected only a baseline and one post-entry read")
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "instant")
  }

  /// A keyboard that is opening reports its frame divided by the display scale once. The fill takes
  /// that read again instead of waiting out the window for a frame that never returns.
  @MainActor
  func testFillCommandReadsAScaledDownBaselineAgain() throws {
    let field = try launchTextEntryWitness(prefilled: true)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    let (frame, scaledDown) = try keyboardFrameAndItsScaledDownRead()

    var polls = 0
    textEntryKeyboardSettleReadForTesting = {
      defer { polls += 1 }
      return polls == 0 ? scaledDown : frame
    }
    defer { textEntryKeyboardSettleReadForTesting = nil }

    let response = try executeWitnessEntry(field, text: "instant")

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(polls, 3, "expected two baseline reads and one post-entry read")
  }

  /// A scaled-down frame proves that a keyboard is up. Reads after it that find no keyboard do not undo
  /// that, so the fill waits instead of answering at once.
  @MainActor
  func testFillCommandWaitsWhenTheKeyboardIsMissingAfterAScaledDownRead() throws {
    let (_, scaledDown) = try keyboardFrameAndItsScaledDownRead()
    try assertFillWaitsOutTheWindow { $0 == 0 ? scaledDown : nil }
  }

  /// With only scaled-down reads the fill has no frame to compare a minimized keyboard with, so it does
  /// not take that keyboard's stable frame for a settled one.
  @MainActor
  func testFillCommandWaitsOnAMinimizedKeyboardWhenEveryBaselineReadIsScaledDown() throws {
    let (_, scaledDown) = try keyboardFrameAndItsScaledDownRead()
    try assertFillWaitsOutTheWindow { $0 < 5 ? scaledDown : Self.keyboardSettleMinimizedFrame }
  }

  @MainActor
  private func keyboardFrameAndItsScaledDownRead() throws -> (frame: CGRect, scaledDown: CGRect) {
    let screen = try XCTUnwrap(soleDisplayPortraitSize())
    let scale = try XCTUnwrap(mainOwned.soleDisplayMeasurement?.scale)
    let frame = CGRect(x: 0, y: 500, width: screen.width, height: 336)
    return (frame, frame.applying(CGAffineTransform(scaleX: 1 / scale, y: 1 / scale)))
  }

  /// Fills with the keyboard frame `read` gives for each read, and requires the settle's whole window
  /// between the last read before typing and the answer.
  @MainActor
  private func assertFillWaitsOutTheWindow(_ read: @escaping (Int) -> CGRect?) throws {
    let field = try launchTextEntryWitness(prefilled: true)
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    var readTimes: [TimeInterval] = []
    textEntryKeyboardSettleReadForTesting = {
      readTimes.append(ProcessInfo.processInfo.systemUptime)
      return read(readTimes.count - 1)
    }
    defer { textEntryKeyboardSettleReadForTesting = nil }

    let response = try executeWitnessEntry(field, text: "waits")

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertGreaterThan(readTimes.count, 6, "the settle polls after the five baseline reads")
    let settleMs = (try XCTUnwrap(readTimes.last) - readTimes[min(5, readTimes.count - 1)]) * 1000
    XCTAssertGreaterThan(settleMs, TextEntryKeyboardSettleTiming.timeout * 1000 - 100)
  }

  @MainActor
  func testFillCommandWaitsForAKeyboardOpenedByFocusWithMissingBaseline() throws {
    let field = try launchTextEntryWitness(
      prefilled: true, extra: ["--agent-device-text-entry-soft-keyboard"]
    )
    defer { invalidateCachedTarget(reason: "unit_test_cleanup"); app.terminate() }
    XCTAssertFalse(app.keyboards.firstMatch.exists)

    var polls = 0
    textEntryKeyboardSettleReadForTesting = {
      defer { polls += 1 }
      // The baseline and the first two reads after typing find no keyboard; the keyboard returns.
      switch polls {
      case 0...2: return nil
      default: return Self.keyboardSettleFrame
      }
    }
    defer { textEntryKeyboardSettleReadForTesting = nil }

    let response = try executeWitnessEntry(field, text: "settled")

    XCTAssertTrue(response.ok, String(describing: response.error))
    try XCTSkipUnless(app.keyboards.firstMatch.exists, "The simulator did not present a software keyboard")
    XCTAssertGreaterThanOrEqual(polls, 12, "expected the settle to hold the returning keyboard")
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "settled")
    XCTAssertEqual(try textEntryWitnessCounts().rejected, 0)
  }
#endif

  // MARK: - The settle's loop under a scripted clock

  /// A scripted read sequence for `runTextEntryKeyboardSettle`: each entry is one frame the
  /// keyboard reports, nil while none is up. The script's clock advances by the settle's poll
  /// interval on every pause, so the loop's window expiry, its reads, and the frames it saw are
  /// one deterministic timeline.
  private struct KeyboardSettleScript {
    let reads: [CGRect?]
    let baseline: CGRect?
    let keyboardUpAtFocus: Bool
    let orientation: Int

    func run(_ tests: RunnerTests) -> (outcome: RunnerTests.TextEntryKeyboardSettleOutcome, readCount: Int) {
      var index = 0
      var clock: TimeInterval = 0
      let outcome = tests.runTextEntryKeyboardSettle(
        observe: {
          defer { index += 1 }
          guard index < reads.count else { return reads.last ?? nil }
          return reads[index]
        },
        baseline: baseline,
        keyboardUpAtFocus: keyboardUpAtFocus,
        portraitSize: CGSize(width: 402, height: 874),
        interfaceOrientation: orientation,
        sleep: { clock += $0 },
        now: { clock }
      )
      if outcome == .expired {
        XCTAssertEqual(clock, TextEntryKeyboardSettleTiming.timeout, accuracy: 0.0001)
      }
      return (outcome, index)
    }
  }

  private func keyboardSettleScript(
    _ reads: [CGRect?],
    baseline: CGRect?,
    keyboardUpAtFocus: Bool = false,
    orientation: Int = RunnerInterfaceOrientation.portrait
  ) -> KeyboardSettleScript {
    KeyboardSettleScript(
      reads: reads,
      baseline: baseline,
      keyboardUpAtFocus: keyboardUpAtFocus,
      orientation: orientation
    )
  }

  private static let keyboardSettleFrame = CGRect(x: 0, y: 500, width: 402, height: 336)
  private static let keyboardSettleMovedFrame = CGRect(x: 0, y: 480, width: 402, height: 356)
  /// A frame the keyboard reports while it is minimized off the bottom of the screen.
  private static let keyboardSettleOffscreenFrame = CGRect(x: 0, y: 900, width: 402, height: 336)
  /// The frame iOS 27.2 reports for the minimized keyboard: on screen, stable, away from the
  /// baseline the command observed after focus (#5658).
  private static let keyboardSettleMinimizedFrame = CGRect(x: 0, y: 722, width: 402, height: 245)

  /// The keyboard matches the baseline the command observed after focus: the settle answers on
  /// the first read with no wait. This is the ordinary stable path.
  func testKeyboardSettleAnswersAtOnceOnTheBaselineFrame() {
    let script = keyboardSettleScript([Self.keyboardSettleFrame], baseline: Self.keyboardSettleFrame)
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .settled)
    XCTAssertEqual(readCount, 1)
  }

  /// The iOS 27 shape of #5658: the keyboard drops as the last key record runs and returns about
  /// a second later. The settle waits the disappearance out and answers on the first read that
  /// holds the frame the command observed after focus, so the command does not return while the
  /// keyboard is down.
  func testKeyboardSettleWaitsOutADisappearanceAndTheReturningKeyboard() {
    let script = keyboardSettleScript(
      [nil, nil, Self.keyboardSettleMovedFrame, Self.keyboardSettleFrame, Self.keyboardSettleFrame],
      baseline: Self.keyboardSettleFrame
    )
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .settled)
    XCTAssertEqual(readCount, 14)
  }

  /// A keyboard minimized off the bottom of the screen is hidden, not settled: its frame reports
  /// but lies below the screen. The settle waits it out until the keyboard returns on screen and
  /// holds the frame the command observed after focus.
  func testKeyboardSettleWaitsOutAnOffscreenKeyboardUntilItReturns() {
    let script = keyboardSettleScript(
      [Self.keyboardSettleOffscreenFrame, Self.keyboardSettleOffscreenFrame, Self.keyboardSettleMovedFrame, Self.keyboardSettleFrame, Self.keyboardSettleFrame],
      baseline: Self.keyboardSettleFrame
    )
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .settled)
    XCTAssertEqual(readCount, 14)
  }

  func testKeyboardSettleWaitsForRecoveryBelowTheLandscapeScreen() {
    let hidden = CGRect(x: 0, y: 402, width: 874, height: 192)
    let visible = CGRect(x: 0, y: 210, width: 874, height: 192)
    for orientation in [RunnerInterfaceOrientation.landscapeLeft, RunnerInterfaceOrientation.landscapeRight] {
      let script = keyboardSettleScript([hidden, hidden, visible], baseline: visible, orientation: orientation)
      let (outcome, readCount) = script.run(self)
      XCTAssertEqual(outcome, .settled)
      XCTAssertEqual(readCount, 13)
    }
  }

  /// No keyboard was up after focus and none is up: a hardware keyboard or a custom input view.
  /// The first read settles without a wait, so this path adds no delay.
  func testKeyboardSettleAnswersAtOnceWithNoBaselineAndNoKeyboard() {
    let script = keyboardSettleScript([nil], baseline: nil)
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .settled)
    XCTAssertEqual(readCount, 1)
  }

  /// A keyboard was up around focus but the read after typing finds none, so it is still arriving
  /// or the key records minimized it: the settle waits the absence out instead of answering at
  /// once, and settles once two reads hold a frame.
  func testKeyboardSettleWaitsOutAnAbsentKeyboardThatWasExpectedAtFocus() {
    let script = keyboardSettleScript(
      [nil, nil, Self.keyboardSettleFrame, Self.keyboardSettleFrame],
      baseline: nil,
      keyboardUpAtFocus: true
    )
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .settled)
    XCTAssertEqual(readCount, 14)
  }

  /// The same expected keyboard never arrives: the window bounds the wait and expires, so the
  /// command still answers.
  func testKeyboardSettleExpiresItsWindowOnAnAbsentKeyboardThatWasExpectedAtFocus() {
    let timing = TextEntryKeyboardSettleTiming.self
    let count = Int(ceil(timing.timeout / timing.pollInterval)) + 2
    let script = keyboardSettleScript(Array(repeating: nil as CGRect?, count: count), baseline: nil, keyboardUpAtFocus: true)
    XCTAssertEqual(script.run(self).outcome, .expired)
  }

  /// The keyboard returns but is still moving: the frames it reports differ from each other and
  /// from the baseline the command observed, so the settle keeps waiting until a read holds the
  /// returned frame.
  func testKeyboardSettleWaitsForAMovingKeyboardToStop() {
    let script = keyboardSettleScript(
      [Self.keyboardSettleOffscreenFrame, Self.keyboardSettleMovedFrame, Self.keyboardSettleFrame, Self.keyboardSettleFrame],
      baseline: Self.keyboardSettleFrame
    )
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .settled)
    XCTAssertEqual(readCount, 13)
  }

  /// The iOS 27.2 shape of #5658 that a stable away-from-baseline read must not settle: the
  /// minimized keyboard reports an on-screen frame that holds across reads while the layout has
  /// not returned. The settle waits for the baseline frame instead of answering on the hold.
  func testKeyboardSettleWaitsOutAStableKeyboardAwayFromItsBaseline() {
    let script = keyboardSettleScript(
      [Self.keyboardSettleMinimizedFrame, Self.keyboardSettleMinimizedFrame, Self.keyboardSettleFrame, Self.keyboardSettleFrame],
      baseline: Self.keyboardSettleFrame
    )
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .settled)
    XCTAssertEqual(readCount, 13)
  }

  /// The hold measures the return, not the first glimpse of it: a keyboard that leaves again
  /// while its return is held voids the hold, and the next return is held from its own start.
  func testKeyboardSettleRestartsTheHoldWhenTheKeyboardLeavesAgain() {
    let script = keyboardSettleScript(
      [nil, Self.keyboardSettleFrame, Self.keyboardSettleMinimizedFrame, Self.keyboardSettleFrame],
      baseline: Self.keyboardSettleFrame
    )
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .settled)
    // The first return starts a hold at elapsed 0.05; the departure at 0.10 voids it; the second
    // return starts a hold at 0.15 and settles when 0.5 s have passed since.
    XCTAssertEqual(readCount, 14)
  }

  /// The window is a bound, not a promise: a keyboard that never holds one frame expires the
  /// settle, which answers rather than fails because the text is already in the field and the
  /// command succeeded.
  func testKeyboardSettleExpiresItsWindowOnAKeyboardThatNeverStabilizes() {
    let timing = TextEntryKeyboardSettleTiming.self
    let count = Int(ceil(timing.timeout / timing.pollInterval)) + 2
    let reads = (0..<count).map { step -> CGRect? in
      step.isMultiple(of: 2) ? Self.keyboardSettleMovedFrame : Self.keyboardSettleOffscreenFrame
    }
    let script = keyboardSettleScript(reads, baseline: Self.keyboardSettleFrame)
    XCTAssertEqual(script.run(self).outcome, .expired)
  }

  // MARK: - The settle's admission

  func testKeyboardSettleRemembersAFrameAcrossLaterMissingReads() {
    let frame = Self.keyboardSettleFrame
    let script = keyboardSettleScript([frame, nil, nil, frame, frame], baseline: nil)
    XCTAssertEqual(script.run(self).readCount, 15)
  }

  func testKeyboardFrameIsScaledDownOnlyWhenItScalesUpToTheScreen() {
    let screen = CGSize(width: 402, height: 874)
    func scaledDown(width: CGFloat, screen: CGSize? = screen, scale: CGFloat = 3) -> Bool {
      Self.keyboardFrameIsScaledDown(CGRect(x: 0, y: 194, width: width, height: 78), portraitSize: screen, scale: scale)
    }
    XCTAssertTrue(scaledDown(width: 134))
    XCTAssertTrue(scaledDown(width: 874 / 3), "landscape")
    XCTAssertFalse(scaledDown(width: 402))
    XCTAssertFalse(scaledDown(width: 320), "a floating keyboard")
    XCTAssertFalse(scaledDown(width: 402, scale: 1))
    XCTAssertFalse(scaledDown(width: 134, screen: nil))
  }

  func testKeyboardSettleAdmissionByModeAndText() {
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .replacement, text: "hello"))
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .append, text: "hello"))
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .none, text: "hello"))
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .append, text: "a\nb"))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .replacement, text: "ada@example.test\n"))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .append, text: "query\r\n"))
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .replacement, text: ""))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .none, text: "\n"))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .none, text: "\r"))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .append, text: ""))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .none, text: ""))
  }

  /// The verdict's own table, independent of the loop: a frame equal to the baseline settles at
  /// once, an absent keyboard settles only with no baseline and no keyboard expected at focus, an
  /// offscreen frame is hidden, and the window bounds every wait.
  func testKeyboardSettleVerdictTable() {
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleFrame, previousFrame: nil, baseline: Self.keyboardSettleFrame,
        screenHeight: 874, elapsed: 0
      ),
      .settled
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleFrame, previousFrame: nil, baseline: nil,
        screenHeight: 874, elapsed: 0
      ),
      nil
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleFrame,
        previousFrame: .some(Self.keyboardSettleFrame),
        baseline: nil,
        screenHeight: 874,
        elapsed: 0.05
      ),
      .settled
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: nil, previousFrame: nil, baseline: nil, screenHeight: 874, elapsed: 0
      ),
      .settled
    )
    // An absent keyboard that was expected at focus is still arriving, so it keeps waiting inside
    // the window instead of settling, and expires at the deadline.
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: nil, previousFrame: nil, baseline: nil, screenHeight: 874, elapsed: 0,
        keyboardUpAtFocus: true
      ),
      nil
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: nil, previousFrame: nil, baseline: nil, screenHeight: 874,
        elapsed: TextEntryKeyboardSettleTiming.timeout, keyboardUpAtFocus: true
      ),
      .expired
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: nil, previousFrame: nil, baseline: Self.keyboardSettleFrame, screenHeight: 874, elapsed: 0
      ),
      nil
    )
    // An absent keyboard with a baseline waits for its return, and the window bounds that wait:
    // at the deadline it expires rather than keeping the command from ever answering.
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: nil, previousFrame: nil, baseline: Self.keyboardSettleFrame, screenHeight: 874,
        elapsed: TextEntryKeyboardSettleTiming.timeout
      ),
      .expired
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleOffscreenFrame, previousFrame: nil, baseline: nil,
        screenHeight: 874, elapsed: 0
      ),
      nil
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleOffscreenFrame, previousFrame: nil, baseline: nil,
        screenHeight: 874, elapsed: TextEntryKeyboardSettleTiming.timeout
      ),
      .expired
    )
    // A stable frame away from the baseline is a keyboard that has not returned to where the
    // command observed it, so it keeps waiting inside the window and expires at the deadline.
    // Two matching reads there are not a settled layout.
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleMinimizedFrame,
        previousFrame: .some(Self.keyboardSettleMinimizedFrame),
        baseline: Self.keyboardSettleFrame,
        screenHeight: 874,
        elapsed: 0.05
      ),
      nil
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleMinimizedFrame,
        previousFrame: .some(Self.keyboardSettleMinimizedFrame),
        baseline: Self.keyboardSettleFrame,
        screenHeight: 874,
        elapsed: TextEntryKeyboardSettleTiming.timeout
      ),
      .expired
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleMovedFrame,
        previousFrame: .some(Self.keyboardSettleFrame),
        baseline: nil,
        screenHeight: 874,
        elapsed: 0.05
      ),
      nil
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleMovedFrame,
        previousFrame: .some(Self.keyboardSettleFrame),
        baseline: nil,
        screenHeight: 874,
        elapsed: TextEntryKeyboardSettleTiming.timeout
      ),
      .expired
    )
  }
#endif
}