import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS) && targetEnvironment(simulator)
// The witness fixture the command-level settle cases below drive.
import AgentDeviceSnapshotPresentation
#endif

// The keyboard settle a successful `type` or `fill` makes before it answers ok (#5658). Every
// case drives the production loop through `runTextEntryKeyboardSettle` with recorded keyboard
// frames and a scripted clock, so the frames the loop saw and the window it measured against are
// the test's, not the host's. The two command cases drive a whole `type` command through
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
      // The keyboard dropped as the last key record ran and is still moving back: the first two
      // reads are a hidden frame, the next two differ as it returns, and the fifth read holds the
      // returned frame, so the settle must poll five times and hold its answer until the reads do.
      switch polls {
      case 0...1: return Self.keyboardSettleOffscreenFrame
      case 2: return Self.keyboardSettleMovedFrame
      default: return Self.keyboardSettleFrame
      }
    }
    defer { textEntryKeyboardSettleReadForTesting = nil }

    let response = try executeWitnessEntry(field, text: "settled")

    XCTAssertTrue(response.ok, String(describing: response.error))
    XCTAssertEqual(polls, 5, "the settle stopped polling before two reads held one frame")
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
    XCTAssertEqual(polls, 1, "the settle polled past a settled first read")
    XCTAssertEqual(app.staticTexts["agent-device-text-entry-value-reads"].value as? String, "instant")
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
    let screenHeight: CGFloat?
    let pollInterval: TimeInterval
    let timeout: TimeInterval

    func run(_ tests: RunnerTests) -> (outcome: RunnerTests.TextEntryKeyboardSettleOutcome, readCount: Int) {
      var index = 0
      var clock = Date()
      let start = clock
      let outcome = tests.runTextEntryKeyboardSettle(
        observe: {
          defer { index += 1 }
          guard index < reads.count else { return reads.last ?? nil }
          return reads[index]
        },
        baseline: baseline,
        screenHeight: screenHeight,
        sleep: { interval in
          clock = start.addingTimeInterval(clock.timeIntervalSince(start) + interval)
          precondition(
            clock.timeIntervalSince(start) <= timeout + pollInterval,
            "the settle outlived its window"
          )
        },
        now: { clock }
      )
      return (outcome, index)
    }
  }

  private static let keyboardSettleScriptPollInterval: TimeInterval = 0.05
  private static let keyboardSettleScriptTimeout: TimeInterval = 2.0

  private func keyboardSettleScript(
    _ reads: [CGRect?],
    baseline: CGRect?,
    screenHeight: CGFloat? = 874
  ) -> KeyboardSettleScript {
    KeyboardSettleScript(
      reads: reads,
      baseline: baseline,
      screenHeight: screenHeight,
      pollInterval: Self.keyboardSettleScriptPollInterval,
      timeout: Self.keyboardSettleScriptTimeout
    )
  }

  private static let keyboardSettleFrame = CGRect(x: 0, y: 500, width: 402, height: 336)
  private static let keyboardSettleMovedFrame = CGRect(x: 0, y: 480, width: 402, height: 356)
  /// A frame the keyboard reports while it is minimized off the bottom of the screen.
  private static let keyboardSettleOffscreenFrame = CGRect(x: 0, y: 900, width: 402, height: 336)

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
    XCTAssertEqual(readCount, 4)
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
    XCTAssertEqual(readCount, 4)
  }

  /// No keyboard was up after focus and none is up: a hardware keyboard or a custom input view.
  /// The first read settles without a wait, so this path adds no delay.
  func testKeyboardSettleAnswersAtOnceWithNoBaselineAndNoKeyboard() {
    let script = keyboardSettleScript([nil], baseline: nil)
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .settled)
    XCTAssertEqual(readCount, 1)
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
    XCTAssertEqual(readCount, 3)
  }

  /// The window is a bound, not a promise: a keyboard that never holds one frame expires the
  /// settle, which answers rather than fails because the text is already in the field and the
  /// command succeeded.
  func testKeyboardSettleExpiresItsWindowOnAKeyboardThatNeverStabilizes() {
    // 42 distinct frames, none of them the baseline the command observed: no two consecutive
    // reads agree inside the window, so the loop can never see a held frame and the window is the
    // only way out.
    let reads = (0..<42).map { step -> CGRect? in
      CGRect(x: 0, y: 479 - CGFloat(step), width: 402, height: 336)
    }
    let script = keyboardSettleScript(reads, baseline: Self.keyboardSettleFrame)
    let (outcome, readCount) = script.run(self)
    XCTAssertEqual(outcome, .expired)
    XCTAssertEqual(
      Double(readCount - 1) * Self.keyboardSettleScriptPollInterval,
      Self.keyboardSettleScriptTimeout + Self.keyboardSettleScriptPollInterval,
      accuracy: 0.0001
    )
  }

  // MARK: - The settle's admission

  /// Ordinary entry text leaves a keyboard up, so the settle applies. A text of only submit keys
  /// can make the app dismiss the keyboard on purpose, so the settle stays out of it. An empty
  /// text applies only to a replacement, whose clear posts key records; an empty append posts
  /// nothing and adds no wait.
  func testKeyboardSettleAdmissionByModeAndText() {
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .replacement, text: "hello"))
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .append, text: "hello"))
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .none, text: "hello"))
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .replacement, text: "ada@example.test\n"))
    XCTAssertTrue(Self.textEntryKeyboardSettleApplies(repairMode: .replacement, text: ""))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .none, text: "\n"))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .none, text: "\r"))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .append, text: ""))
    XCTAssertFalse(Self.textEntryKeyboardSettleApplies(repairMode: .none, text: ""))
  }

  /// The verdict's own table, independent of the loop: a frame equal to the baseline settles at
  /// once, an absent keyboard settles only with no baseline, an offscreen frame is hidden, and
  /// the window bounds every wait.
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
      .keepWaiting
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
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: nil, previousFrame: nil, baseline: Self.keyboardSettleFrame, screenHeight: 874, elapsed: 0
      ),
      .keepWaiting
    )
    // An absent keyboard with a baseline waits for its return, and the window bounds that wait:
    // at the deadline it expires rather than keeping the command from ever answering.
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: nil, previousFrame: nil, baseline: Self.keyboardSettleFrame, screenHeight: 874,
        elapsed: Self.keyboardSettleScriptTimeout
      ),
      .settled
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleOffscreenFrame, previousFrame: nil, baseline: nil,
        screenHeight: 874, elapsed: 0
      ),
      .keepWaiting
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleOffscreenFrame, previousFrame: nil, baseline: nil,
        screenHeight: 874, elapsed: Self.keyboardSettleScriptTimeout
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
      .keepWaiting
    )
    XCTAssertEqual(
      Self.textEntryKeyboardSettleStep(
        frame: Self.keyboardSettleMovedFrame,
        previousFrame: .some(Self.keyboardSettleFrame),
        baseline: nil,
        screenHeight: 874,
        elapsed: Self.keyboardSettleScriptTimeout
      ),
      .expired
    )
  }
#endif
}