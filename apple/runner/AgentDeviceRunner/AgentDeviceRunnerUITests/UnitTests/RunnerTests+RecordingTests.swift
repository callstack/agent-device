import XCTest
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

extension RunnerTests {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
  func testRecordStopIsIdempotentAfterNativeRecorderAlreadyStopped() throws {
    activeRecording = nil

    for commandId in ["record-stop-recovery-one", "record-stop-recovery-two"] {
      let json = #"{"command":"recordStop","commandId":"\#(commandId)"}"#
      let command = try JSONDecoder().decode(Command.self, from: Data(json.utf8))
      let response = try execute(command: command)

      XCTAssertTrue(response.ok)
      XCTAssertEqual(response.data?.message, "recording already stopped")
      XCTAssertNil(activeRecording)
    }
  }

  func testScreenRecorderClampsNonMonotonicFrameTimestamps() {
    let recorder = ScreenRecorder(outputPath: "", fps: 30)

    XCTAssertEqual(recorder.allocateTimestampForTesting(100), 100)
    // The helper records each returned value as an accepted frame.
    XCTAssertEqual(recorder.allocateTimestampForTesting(0), 101)
  }

  func testRecordingBootstrapErrorKeepsTheTypedRefusalAndFallsBackGenerically() {
    // A capture that refused is the honest bootstrap error; nothing refusing keeps the pre-panel
    // untyped record error, so the iOS typed path and the macOS generic path are both pinned (#2728).
    let typed = RunnerTests.recordingBootstrapError(from: .unresolvedWindow)
    XCTAssertEqual(
      (typed as? RunnerAppScreenCaptureFailure)?.wireCode,
      "APP_SCREEN_WINDOW_UNRESOLVED"
    )

    let generic = RunnerTests.recordingBootstrapError(from: nil)
    XCTAssertNil(generic as? RunnerAppScreenCaptureFailure)
    XCTAssertEqual((generic as NSError).code, 1)
  }

  func testRecordingStartSurfacesACaptureRefusalAsATypedCode() {
    // The bootstrap frame is required, so a no-window refusal must travel as its own code rather than
    // the generic record error it used to collapse into; a real writer failure keeps its message (#2728).
    let refusal = RunnerTests.recordingStartErrorPayload(
      for: RunnerAppScreenCaptureFailure.unresolvedWindow
    )
    XCTAssertEqual(refusal.code, "APP_SCREEN_WINDOW_UNRESOLVED")
    XCTAssertNotNil(refusal.hint)

    let writerFailure = NSError(
      domain: "AgentDeviceRunner.Record",
      code: 5,
      userInfo: [NSLocalizedDescriptionKey: "failed to append frame"]
    )
    let generic = RunnerTests.recordingStartErrorPayload(for: writerFailure)
    XCTAssertNil(generic.code)
    XCTAssertTrue(generic.message.contains("failed to start recording"))
    XCTAssertTrue(generic.message.contains("failed to append frame"))
  }
#endif
}

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
extension RunnerTests {
  func testRecordStartThrowsTheCaptureRefusalItReceived() throws {
    // The bootstrap frame is required, so `record start` must surface the exact refusal its capture
    // saw rather than the generic "failed to capture initial frame" every refusal used to collapse
    // into, and that refusal must reach the host as its own code. Driving `start` with an always-
    // refusing capture and mapping the ACTUAL thrown error — not a re-typed literal — proves the
    // bootstrap forwards its last refusal end to end; the pure mapping tests cannot catch that wiring.
    let outputPath = (NSTemporaryDirectory() as NSString).appendingPathComponent(
      "record-refusal-\(UUID().uuidString).mp4"
    )
    let recorder = ScreenRecorder(outputPath: outputPath, fps: 30)

    var captureCalls = 0
    var thrown: Error?
    XCTAssertThrowsError(
      try recorder.start(
        bootstrap: {
          captureCalls += 1
          return .failure(.unresolvedWindow)
        },
        frame: { nil }
      )
    ) { error in
      thrown = error
      XCTAssertEqual(
        (error as? RunnerAppScreenCaptureFailure)?.wireCode,
        "APP_SCREEN_WINDOW_UNRESOLVED",
        "the thrown bootstrap error is the refusal the capture returned"
      )
    }
    XCTAssertGreaterThan(captureCalls, 0, "the bootstrap must poll the injected capture")

    // The refusal the bootstrap actually threw maps to its own host code, not the generic record error.
    let payload = RunnerTests.recordingStartErrorPayload(for: try XCTUnwrap(thrown))
    XCTAssertEqual(payload.code, "APP_SCREEN_WINDOW_UNRESOLVED")
  }

  @MainActor
  func testRecordingSurvivesTargetAppExitMidRecording() throws {
    app.launch()
    defer {
      invalidateCachedTarget(reason: "unit_test_cleanup")
      app.terminate()
    }
    XCTAssertTrue(app.windows.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
    let outputPath = recordingTestOutputPath()
    defer { try? FileManager.default.removeItem(atPath: outputPath) }
    let recorder = ScreenRecorder(outputPath: outputPath, fps: 10)
    let failuresBefore = currentXCTestFailureCount()
    try startRecording(recorder) { [weak self] in
      guard let self else { return .failure(.unresolvedScreen) }
      return self.captureRunnerFrameResult(app: self.app, litPanel: nil)
    }
    defer { try? recorder.stop() }
    XCTAssertTrue(
      pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= 2 }),
      "recording must capture initial frames while the app is running"
    )

    app.terminate()
    let framesAtTerminate = recorder.appendedFrameSnapshotForTesting().count
    let capturedAfterTerminate = pumpMainThread(until: {
      recorder.appendedFrameSnapshotForTesting().count >= framesAtTerminate + 3
    })
    let recordedFailureDuringExit = didRecordXCTestFailure(since: failuresBefore)
    let abandonedAfterExit = hasAbandonedMainThreadWork()

    try recorder.stop()
    XCTAssertFalse(
      recordedFailureDuringExit,
      "target app exit during recording must not record an XCTest failure"
    )
    XCTAssertFalse(
      abandonedAfterExit,
      "not-running target app must not retry windows.firstMatch.exists past the recording frame slice"
    )
    XCTAssertTrue(
      capturedAfterTerminate,
      "recording must keep capturing frames via the system surface after the target app exits"
    )
    let attributes = try FileManager.default.attributesOfItem(atPath: outputPath)
    let fileSize = (attributes[.size] as? NSNumber)?.int64Value ?? 0
    XCTAssertGreaterThan(fileSize, 0, "finalized recording file must be non-empty")
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
/// Frames for a recording test. Every capture draws a new image, so an appended frame is identified
/// by instance, and holds the calling thread for `captureDelay` like a screenshot round trip. An
/// armed wedge makes the next capture block the main thread until released, and remembers the image
/// that capture will hand back late.
private final class RecordingFrameSource {
  static let side = 128
  private let captureDelay: TimeInterval
  private let lock = NSLock()
  private var wedgeArmed = false
  private var wedgedImage: RunnerImage?
  let wedgeEntered = DispatchSemaphore(value: 0)
  let releaseWedge = DispatchSemaphore(value: 0)

  init(captureDelay: TimeInterval = 0) {
    self.captureDelay = captureDelay
  }

  var lateImage: RunnerImage? {
    lock.lock()
    defer { lock.unlock() }
    return wedgedImage
  }

  func armWedge() {
    lock.lock()
    wedgeArmed = true
    lock.unlock()
  }

  func capture() -> Result<CapturedAppScreen, RunnerAppScreenCaptureFailure> {
    if captureDelay > 0 {
      Thread.sleep(forTimeInterval: captureDelay)
    }
    let image = Self.makeImage()
    lock.lock()
    let wedge = wedgeArmed
    wedgeArmed = false
    if wedge {
      wedgedImage = image
    }
    lock.unlock()
    if wedge {
      wedgeEntered.signal()
      _ = releaseWedge.wait(timeout: .now() + 10)
    }
    return .success(
      CapturedAppScreen(
        image: image,
        displayID: 0,
        pixelWidth: Self.side,
        pixelHeight: Self.side,
        pixelsPerPoint: 1
      )
    )
  }

  private static func makeImage() -> RunnerImage {
    let context = CGContext(
      data: nil,
      width: side,
      height: side,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue
    )!
    context.setFillColor(red: 0, green: 0.4, blue: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: side, height: side))
    let cgImage = context.makeImage()!
    #if canImport(UIKit)
    return UIImage(cgImage: cgImage)
    #else
    return NSImage(cgImage: cgImage, size: NSSize(width: side, height: side))
    #endif
  }
}

/// Samples, off main, the readers that commands consult for main-thread occupancy until stopped.
private final class MainThreadOccupancySampler {
  private let lock = NSLock()
  private var stopped = false
  private let done = DispatchSemaphore(value: 0)
  private(set) var sampled = false
  private(set) var sawBusy = false
  private(set) var sawAbandoned = false
  private(set) var sawXCTestTierSkip = false

  init(runner: RunnerTests) {
    DispatchQueue(label: "agent-device.runner.tests.occupancy-sampler").async {
      defer { self.done.signal() }
      while !self.isStopped {
        let busy = runner.currentMainThreadBusyState().reportsMainThreadBusy
        let abandoned = runner.hasAbandonedMainThreadWork()
        let tierSkip = runner.shouldSkipSnapshotBackendForAbandonedMainThreadWork(.recursiveTree)
        self.lock.lock()
        self.sampled = true
        self.sawBusy = self.sawBusy || busy
        self.sawAbandoned = self.sawAbandoned || abandoned
        self.sawXCTestTierSkip = self.sawXCTestTierSkip || tierSkip
        self.lock.unlock()
        usleep(2_000)
      }
    }
  }

  private var isStopped: Bool {
    lock.lock()
    defer { lock.unlock() }
    return stopped
  }

  func stop() {
    lock.lock()
    stopped = true
    lock.unlock()
    _ = done.wait(timeout: .now() + 2)
  }
}

extension RunnerTests {
  func testRecordingFrameTimeoutDropsTheFrameAndResumesOnceTheWorkDrains() throws {
    let source = RecordingFrameSource()
    let recorder = ScreenRecorder(outputPath: recordingTestOutputPath(), fps: 10)
    try startRecording(recorder, from: source)
    defer { try? recorder.stop() }
    XCTAssertTrue(pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= 3 }))

    final class Observation {
      var abandonedWhileWedged: Int?
      var framesWhileWedged: Int?
      var secondsToAbandon: TimeInterval?
    }
    let observation = Observation()
    let observed = expectation(description: "the wedged frame was abandoned and released")
    source.armWedge()
    DispatchQueue(label: "agent-device.runner.tests.recording-timeout").async {
      defer {
        source.releaseWedge.signal()
        observed.fulfill()
      }
      guard source.wedgeEntered.wait(timeout: .now() + 3) == .success else { return }
      let enteredAt = Date()
      guard self.waitOffMain(until: { self.hasAbandonedMainThreadWork() }) else { return }
      observation.secondsToAbandon = Date().timeIntervalSince(enteredAt)
      self.mainThreadWorkLock.lock()
      observation.abandonedWhileWedged = self.abandonedMainThreadWorkCount
      self.mainThreadWorkLock.unlock()
      observation.framesWhileWedged = recorder.appendedFrameSnapshotForTesting().count
    }
    wait(for: [observed], timeout: 15)

    let framesAtRelease = observation.framesWhileWedged ?? 0
    XCTAssertTrue(
      pumpMainThread(until: {
        !self.hasAbandonedMainThreadWork()
          && recorder.appendedFrameSnapshotForTesting().count >= framesAtRelease + 2
      }),
      "the abandoned capture drains and the recorder appends frames again"
    )
    XCTAssertEqual(observation.abandonedWhileWedged, 1, "the timed-out frame counts as abandoned")
    XCTAssertLessThan(
      observation.secondsToAbandon ?? .infinity,
      recordingFrameCaptureTimeout + 1,
      "a frame is bounded by the recording capture timeout, not the command watchdog"
    )
    let lateImage = try XCTUnwrap(source.lateImage)
    XCTAssertFalse(
      recorder.appendedFrameSnapshotForTesting().contains { $0 === lateImage },
      "the late result of the abandoned capture is never appended"
    )
  }

  func testRecordingPersistentWedgeKeepsOneCaptureQueuedOnMain() throws {
    let source = RecordingFrameSource()
    let recorder = ScreenRecorder(outputPath: recordingTestOutputPath(), fps: 20)
    try startRecording(recorder, from: source)
    defer { try? recorder.stop() }
    XCTAssertTrue(pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= 2 }))

    final class Observation {
      var maxAbandoned = 0
      var maxInFlight = 0
    }
    let observation = Observation()
    let observed = expectation(description: "the wedge was held for many ticks")
    source.armWedge()
    DispatchQueue(label: "agent-device.runner.tests.recording-wedge").async {
      defer {
        source.releaseWedge.signal()
        observed.fulfill()
      }
      guard source.wedgeEntered.wait(timeout: .now() + 3) == .success else { return }
      let holdUntil = Date().addingTimeInterval(self.recordingFrameCaptureTimeout * 2.5)
      while Date() < holdUntil {
        self.mainThreadWorkLock.lock()
        observation.maxAbandoned = max(observation.maxAbandoned, self.abandonedMainThreadWorkCount)
        observation.maxInFlight = max(observation.maxInFlight, self.mainThreadWorkInFlightCount)
        self.mainThreadWorkLock.unlock()
        usleep(10_000)
      }
    }
    wait(for: [observed], timeout: 15)
    XCTAssertTrue(pumpMainThread(until: { !self.hasAbandonedMainThreadWork() }))

    XCTAssertEqual(
      observation.maxAbandoned,
      1,
      "every tick against a wedged main thread leaves one recorder capture pending, not one per tick"
    )
    XCTAssertEqual(observation.maxInFlight, 1, "skipped ticks dispatch nothing to main")
  }

  func testRecordingStopDuringATimedOutCaptureAppendsNoLateFrame() throws {
    let source = RecordingFrameSource()
    let recorder = ScreenRecorder(outputPath: recordingTestOutputPath(), fps: 10)
    try startRecording(recorder, from: source)
    XCTAssertTrue(pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= 2 }))

    final class Observation {
      var stopError: Error?
      var stopReturnedWhileWedged = false
      var framesAtStop: Int?
    }
    let observation = Observation()
    runOffMainWhileMainThreadIsWedged(
      source: source,
      label: "agent-device.runner.tests.recording-stop",
      description: "stop returned during the timed-out capture"
    ) {
      do {
        try recorder.stop()
      } catch {
        observation.stopError = error
      }
      observation.stopReturnedWhileWedged = self.hasAbandonedMainThreadWork()
      observation.framesAtStop = recorder.appendedFrameSnapshotForTesting().count
    }
    sleepFor(0.3)

    XCTAssertNil(observation.stopError)
    XCTAssertTrue(observation.stopReturnedWhileWedged, "stop must not wait for the wedged capture")
    XCTAssertEqual(recorder.appendedFrameSnapshotForTesting().count, observation.framesAtStop)
    let lateImage = try XCTUnwrap(source.lateImage)
    XCTAssertFalse(recorder.appendedFrameSnapshotForTesting().contains { $0 === lateImage })
  }

  func testRecordingStopRefusesAFrameThatFinishedAtTheTimeoutBoundary() throws {
    let source = RecordingFrameSource()
    let recorder = ScreenRecorder(outputPath: recordingTestOutputPath(), fps: 10)
    try startRecording(recorder, from: source)
    XCTAssertTrue(pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= 2 }))

    final class Observation {
      var framesAtStop: Int?
    }
    let observation = Observation()
    mainThreadWorkTimedOutForTesting = {
      try? recorder.stop()
      observation.framesAtStop = recorder.appendedFrameSnapshotForTesting().count
      source.releaseWedge.signal()
      DispatchQueue.main.sync {}
    }
    defer { mainThreadWorkTimedOutForTesting = nil }
    source.armWedge()
    XCTAssertTrue(pumpMainThread(until: { observation.framesAtStop != nil }))
    sleepFor(0.3)

    XCTAssertFalse(hasAbandonedMainThreadWork(), "a capture finished at the boundary is not abandoned")
    let lateImage = try XCTUnwrap(source.lateImage)
    XCTAssertFalse(
      recorder.appendedFrameSnapshotForTesting().contains { $0 === lateImage },
      "a frame returned after stop is never appended"
    )
    XCTAssertEqual(recorder.appendedFrameSnapshotForTesting().count, observation.framesAtStop)
  }

  func testRecordingAfterAStopDuringATimedOutCaptureStartsClean() throws {
    let first = RecordingFrameSource()
    let firstRecorder = ScreenRecorder(outputPath: recordingTestOutputPath(), fps: 10)
    try startRecording(firstRecorder, from: first)
    XCTAssertTrue(pumpMainThread(until: { firstRecorder.appendedFrameSnapshotForTesting().count >= 2 }))
    runOffMainWhileMainThreadIsWedged(
      source: first,
      label: "agent-device.runner.tests.recording-restart",
      description: "first recording stopped during its timed-out capture"
    ) {
      try? firstRecorder.stop()
    }
    let firstFrames = firstRecorder.appendedFrameSnapshotForTesting()

    let second = RecordingFrameSource()
    let secondOutputPath = recordingTestOutputPath()
    let secondRecorder = ScreenRecorder(outputPath: secondOutputPath, fps: 10)
    try startRecording(secondRecorder, from: second)
    XCTAssertTrue(pumpMainThread(until: { secondRecorder.appendedFrameSnapshotForTesting().count >= 3 }))
    try secondRecorder.stop()

    let secondFrames = secondRecorder.appendedFrameSnapshotForTesting()
    XCTAssertFalse(secondFrames.contains { frame in firstFrames.contains { $0 === frame } })
    let lateImage = try XCTUnwrap(first.lateImage)
    XCTAssertFalse(secondFrames.contains { $0 === lateImage })
    XCTAssertFalse(firstRecorder.appendedFrameSnapshotForTesting().contains { $0 === lateImage })
    XCTAssertEqual(firstRecorder.appendedFrameSnapshotForTesting().count, firstFrames.count)
    XCTAssertFalse(hasAbandonedMainThreadWork())
    let attributes = try FileManager.default.attributesOfItem(atPath: secondOutputPath)
    XCTAssertGreaterThan((attributes[.size] as? NSNumber)?.intValue ?? 0, 0)
  }

  func testRecordingFrameNeverQueuesBehindACommandsMainThreadWork() throws {
    let source = RecordingFrameSource()
    let recorder = ScreenRecorder(outputPath: recordingTestOutputPath(), fps: 60)
    try startRecording(recorder, from: source)
    defer { try? recorder.stop() }
    XCTAssertTrue(pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= 3 }))

    let occupancy = MainThreadOccupancySampler(runner: self)
    let commandFinished = expectation(description: "the command's main-thread hops finished")
    final class Outcome {
      var error: Error?
    }
    let outcome = Outcome()
    DispatchQueue(label: "agent-device.runner.tests.recording-command").async {
      defer {
        occupancy.stop()
        commandFinished.fulfill()
      }
      do {
        for _ in 0..<2 {
          try self.runMainThreadWork(
            "command_execution",
            timeout: Self.mainThreadExecutionTimeout,
            timeoutError: Self.mainThreadExecutionTimeoutError
          ) {
            Thread.sleep(forTimeInterval: self.recordingFrameCaptureTimeout + 0.3)
          }
        }
      } catch {
        outcome.error = error
      }
    }
    wait(for: [commandFinished], timeout: 15)
    let framesAfterCommand = recorder.appendedFrameSnapshotForTesting().count
    XCTAssertTrue(
      pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= framesAfterCommand + 2 }),
      "the recorder appends frames again once the command leaves main"
    )

    XCTAssertNil(outcome.error)
    XCTAssertTrue(occupancy.sampled, "the sampler ran while the command held main")
    XCTAssertFalse(occupancy.sawBusy, "a recorder tick must not make the busy gate or stamp see occupancy")
    XCTAssertFalse(occupancy.sawAbandoned, "a recorder tick must not mark work abandoned")
    XCTAssertFalse(occupancy.sawXCTestTierSkip, "a recorder tick must not skip XCTest snapshot tiers")
    guard case .idle = currentMainThreadBusyState() else {
      return XCTFail("expected the runner idle after the command")
    }
  }

  func testRecordingFrameSlowerThanTheIntervalStillYieldsFrames() throws {
    let fps: Int32 = 20
    let interval = 1.0 / Double(fps)
    let source = RecordingFrameSource(captureDelay: interval * 1.6)
    let recorder = ScreenRecorder(outputPath: recordingTestOutputPath(), fps: fps)
    try startRecording(recorder, from: source)
    defer { try? recorder.stop() }
    XCTAssertTrue(pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= 2 }))

    let window: TimeInterval = 1.5
    let occupancy = MainThreadOccupancySampler(runner: self)
    let framesBefore = recorder.appendedFrameSnapshotForTesting().count
    sleepFor(window)
    occupancy.stop()
    let yielded = recorder.appendedFrameSnapshotForTesting().count - framesBefore

    XCTAssertGreaterThanOrEqual(
      yielded,
      Int(window / (interval * 1.6) / 3),
      "a capture slower than the interval lowers the frame rate instead of dropping every frame"
    )
    XCTAssertTrue(occupancy.sampled)
    XCTAssertFalse(occupancy.sawAbandoned, "an ordinary slow capture is not abandoned work")
    XCTAssertFalse(occupancy.sawBusy, "an ordinary slow capture keeps the runner available")
  }

  func testRecordStopCommandFinalizesClipWhileMainThreadIsWedged() throws {
    try assertOffMainCommandStopsRecordingWhileMainThreadIsWedged(
      commandName: "recordStop",
      expectedMessage: "recording stopped"
    )
  }

  func testShutdownCommandStopsRecordingWhileMainThreadIsWedged() throws {
    try assertOffMainCommandStopsRecordingWhileMainThreadIsWedged(
      commandName: "shutdown",
      expectedMessage: "shutdown"
    )
  }

  func testRecordingFrameContainsRecordedIssuesAndContinuesCapturingFrames() throws {
    final class IssueInjectionState {
      private let lock = NSLock()
      private var pendingIssue: String?
      private var issuedImages: [RunnerImage] = []

      func arm(_ description: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        pendingIssue = description
        return issuedImages.count
      }

      func consumePendingIssue(for captured: Result<CapturedAppScreen, RunnerAppScreenCaptureFailure>) -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard let description = pendingIssue else { return nil }
        pendingIssue = nil
        if case .success(let screen) = captured {
          issuedImages.append(screen.image)
        }
        return description
      }

      func issuedImageSnapshot() -> [RunnerImage] {
        lock.lock()
        defer { lock.unlock() }
        return issuedImages
      }
    }

    let source = RecordingFrameSource()
    let outputPath = recordingTestOutputPath()
    defer { try? FileManager.default.removeItem(atPath: outputPath) }
    let recorder = ScreenRecorder(outputPath: outputPath, fps: 20)
    let failuresBefore = currentXCTestFailureCount()
    let state = IssueInjectionState()

    try MainActor.assumeIsolated {
      try startRecording(recorder) { [weak self] in
        let captured = source.capture()
        if let description = state.consumePendingIssue(for: captured) {
          self?.record(XCTIssue(type: .assertionFailure, compactDescription: description))
        }
        return captured
      }
    }
    defer { try? recorder.stop() }
    XCTAssertTrue(pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= 2 }))

    for description in [
      "Failed to get matching snapshot: Lost connection to the application (pid 3688).",
      "Failed to get matching snapshot: Timed out while evaluating UI query.",
    ] {
      let seenBefore = state.arm(description)
      XCTAssertTrue(
        pumpMainThread(until: { state.issuedImageSnapshot().count > seenBefore }),
        "the recording pump must execute the tick that records '\(description)'"
      )
    }

    let framesAfterIssues = recorder.appendedFrameSnapshotForTesting().count
    XCTAssertTrue(
      pumpMainThread(until: {
        recorder.appendedFrameSnapshotForTesting().count >= framesAfterIssues + 2
      }),
      "clean ticks must continue appending frames after contained recording issues"
    )

    try recorder.stop()
    XCTAssertFalse(
      didRecordXCTestFailure(since: failuresBefore),
      "a recording_frame XCTIssue must not escape to XCTest and tear down the runner"
    )
    let appended = recorder.appendedFrameSnapshotForTesting()
    let droppedImages = state.issuedImageSnapshot()
    XCTAssertEqual(droppedImages.count, 2)
    for dropped in droppedImages {
      XCTAssertFalse(
        appended.contains { $0 === dropped },
        "a frame whose capture recorded an XCTIssue must be dropped"
      )
    }
    let attributes = try FileManager.default.attributesOfItem(atPath: outputPath)
    let fileSize = (attributes[.size] as? NSNumber)?.int64Value ?? 0
    XCTAssertGreaterThan(fileSize, 0, "finalized recording file must be non-empty")
  }

  private func assertOffMainCommandStopsRecordingWhileMainThreadIsWedged(
    commandName: String,
    expectedMessage: String
  ) throws {
    let source = RecordingFrameSource()
    let outputPath = recordingTestOutputPath()
    defer { try? FileManager.default.removeItem(atPath: outputPath) }
    let recorder = ScreenRecorder(outputPath: outputPath, fps: 10)
    try startRecording(recorder, from: source)
    activeRecording = recorder
    defer { activeRecording = nil }
    XCTAssertTrue(pumpMainThread(until: { recorder.appendedFrameSnapshotForTesting().count >= 2 }))

    final class Observation {
      var response: Response?
      var error: Error?
      var returnedWhileWedged = false
    }
    let observation = Observation()
    runOffMainWhileMainThreadIsWedged(
      source: source,
      label: "agent-device.runner.tests.\(commandName)-command",
      description: "\(commandName) command finished while main thread was wedged"
    ) {
      do {
        let json = #"{"command":"\#(commandName)","commandId":"\#(commandName)-while-wedged"}"#
        let command = try JSONDecoder().decode(Command.self, from: Data(json.utf8))
        guard case .execute = self.commandJournal.accept(command: command) else {
          return
        }
        observation.response = try self.executeAccepted(command: command)
      } catch {
        observation.error = error
      }
      observation.returnedWhileWedged = self.hasAbandonedMainThreadWork()
    }

    XCTAssertNil(observation.error)
    XCTAssertTrue(
      observation.returnedWhileWedged,
      "\(commandName) must stop recording off the main thread"
    )
    XCTAssertEqual(observation.response?.ok, true)
    XCTAssertEqual(observation.response?.data?.message, expectedMessage)
    XCTAssertNil(activeRecording)
    let attributes = try FileManager.default.attributesOfItem(atPath: outputPath)
    let fileSize = (attributes[.size] as? NSNumber)?.int64Value ?? 0
    XCTAssertGreaterThan(fileSize, 0, "finalized recording file must be non-empty")
  }

  private func runOffMainWhileMainThreadIsWedged(
    source: RecordingFrameSource,
    label: String,
    description: String,
    _ work: @escaping () -> Void
  ) {
    let observed = expectation(description: description)
    source.armWedge()
    DispatchQueue(label: label).async {
      defer {
        source.releaseWedge.signal()
        observed.fulfill()
      }
      guard source.wedgeEntered.wait(timeout: .now() + 3) == .success else { return }
      guard self.waitOffMain(until: { self.hasAbandonedMainThreadWork() }) else { return }
      work()
    }
    wait(for: [observed], timeout: 20)
    XCTAssertTrue(pumpMainThread(until: { !self.hasAbandonedMainThreadWork() }))
  }

  private func startRecording(_ recorder: ScreenRecorder, from source: RecordingFrameSource) throws {
    try MainActor.assumeIsolated { try startRecording(recorder) { source.capture() } }
  }

  private func recordingTestOutputPath() -> String {
    (NSTemporaryDirectory() as NSString).appendingPathComponent(
      "record-bounded-\(UUID().uuidString).mp4"
    )
  }

  private func pumpMainThread(timeout: TimeInterval = 5, until condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
      if Date() >= deadline { return false }
      sleepFor(0.01)
    }
    return true
  }

  private func waitOffMain(timeout: TimeInterval = 5, until condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
      if Date() >= deadline { return false }
      usleep(5_000)
    }
    return true
  }
}
#endif
