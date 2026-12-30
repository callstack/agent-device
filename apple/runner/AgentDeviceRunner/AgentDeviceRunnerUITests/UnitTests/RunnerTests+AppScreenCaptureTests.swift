import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
/// One read of contracts/fixtures/screen-capture-metadata.json. The capture decodes through the
/// production `ScreenshotMetadataPayload`, so the table cannot describe a shape this encoder does
/// not write, and this file's re-encode cannot write a shape the table does not describe. The table
/// names no field of its own: this struct and the host's reader in
/// `packages/contracts/src/screen-capture-contract.ts` are the only declarations of the shape, and
/// `packages/contracts/src/screen-capture-contract.test.ts` is the vitest twin (#2728).
private struct ScreenCaptureMetadataTable: Decodable {
  struct Capture: Decodable {
    let name: String
    let metadata: ScreenshotMetadataPayload
  }

  let key: String
  let captures: [Capture]
}

private func loadScreenCaptureMetadataTable() throws -> ScreenCaptureMetadataTable {
  let fixtureURL = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent() // UnitTests
    .deletingLastPathComponent() // AgentDeviceRunnerUITests
    .deletingLastPathComponent() // AgentDeviceRunner
    .deletingLastPathComponent() // runner
    .deletingLastPathComponent() // apple
    .deletingLastPathComponent() // repo root
    .appendingPathComponent("contracts/fixtures/screen-capture-metadata.json")
  return try JSONDecoder().decode(
    ScreenCaptureMetadataTable.self,
    from: Data(contentsOf: fixtureURL)
  )
}

extension RunnerTests {
  func testScreenCaptureFailureCarriesTheBridgeReasonAsItsOwnCode() {
    XCTAssertEqual(
      RunnerAppScreenCaptureFailure(.unresolvedWindow).wireCode,
      "APP_SCREEN_WINDOW_UNRESOLVED"
    )
    XCTAssertEqual(
      RunnerAppScreenCaptureFailure(.unresolvedScreen).wireCode,
      "APP_SCREEN_UNRESOLVED"
    )
    XCTAssertEqual(RunnerAppScreenCaptureFailure(.offLitPanel).wireCode, "APP_SCREEN_OFF_LIT_PANEL")
    // The display resolved and the image did not: a distinct code, because an operator chasing a
    // panel problem is chasing the wrong thing here. This one has no bridge counterpart, so it is
    // named on the Swift reason rather than mapped from one.
    XCTAssertEqual(
      RunnerAppScreenCaptureFailure.unrenderableImage.wireCode,
      "APP_SCREEN_CAPTURE_UNRENDERABLE"
    )
    // A success-shaped reason cannot become a success: the only way here is a caller that forgot to
    // branch, and the capture it describes did not happen.
    XCTAssertEqual(
      RunnerAppScreenCaptureFailure(RunnerApplicationScreenFailure.none).wireCode,
      "APP_SCREEN_UNRESOLVED"
    )
  }

  func testScreenshotDisplayFactsReEncodeEveryGoldenTableRowUnderTheTablesKey() throws {
    let table = try loadScreenCaptureMetadataTable()
    XCTAssertFalse(table.captures.isEmpty, "the table must record at least one measured capture")
    for capture in table.captures {
      let payload = DataPayload(
        message: "tmp/screenshot-1.png",
        screenshotMetadata: capture.metadata
      )
      let encoded = try JSONSerialization.jsonObject(
        with: JSONEncoder().encode(payload)
      ) as? [String: Any]
      XCTAssertEqual(encoded?["message"] as? String, "tmp/screenshot-1.png", capture.name)
      // The host reads these facts under the key the table spells, which neither language restates.
      guard let metadata = encoded?[table.key] as? [String: Any] else {
        return XCTFail("\(capture.name): no display facts under the table's key '\(table.key)'")
      }
      XCTAssertEqual(metadata["displayID"] as? UInt, capture.metadata.displayID, capture.name)
      XCTAssertEqual(metadata["pixelWidth"] as? Int, capture.metadata.pixelWidth, capture.name)
      XCTAssertEqual(metadata["pixelHeight"] as? Int, capture.metadata.pixelHeight, capture.name)
      XCTAssertEqual(
        metadata["pixelsPerPoint"] as? Double,
        capture.metadata.pixelsPerPoint,
        capture.name
      )
    }
  }

  func testScreenshotResultCarriesNoDisplayFactsWhenNothingResolved() throws {
    let key = try loadScreenCaptureMetadataTable().key
    let encoded = try JSONSerialization.jsonObject(
      with: JSONEncoder().encode(DataPayload(message: "tmp/screenshot-1.png"))
    ) as? [String: Any]
    XCTAssertNil(encoded?[key], "a capture that resolved nothing owes no facts either")
  }
}
#endif

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
  import ObjectiveC.runtime

  /// Models the TOCTOU window where `exists` answered `YES` and the target app then terminated
  /// before `frame` ran, so reading `frame` records an `XCTIssue` and yields an empty rect.
  private final class IssueRecordingWindowFixture: NSObject {
    weak var test: XCTestCase?
    let issueDescription: String
    var frameReadCount = 0

    init(test: XCTestCase, issueDescription: String) {
      self.test = test
      self.issueDescription = issueDescription
    }

    @objc var exists: Bool { true }

    @objc var frame: CGRect {
      frameReadCount += 1
      test?.record(XCTIssue(type: .assertionFailure, compactDescription: issueDescription))
      return .zero
    }
  }

  private final class IssueRecordingWindowsQueryFixture: NSObject {
    @objc let firstMatch: IssueRecordingWindowFixture

    init(window: IssueRecordingWindowFixture) {
      self.firstMatch = window
    }
  }

  @MainActor
  private enum ObservedScreenWindowProbe {
    static var targetApp: XCUIApplication?
    static var query: IssueRecordingWindowsQueryFixture?
    static var originalValueForKey: IMP?
  }

  private final class ObservedScreenWindowSwizzle: NSObject {
    nonisolated override func value(forKey key: String) -> Any? {
      MainActor.assumeIsolated {
        if key == "windows", let target = ObservedScreenWindowProbe.targetApp, self === target,
          let query = ObservedScreenWindowProbe.query
        {
          return query
        }
        let original = unsafeBitCast(
          ObservedScreenWindowProbe.originalValueForKey!,
          to: (@convention(c) (AnyObject, Selector, NSString) -> AnyObject?).self
        )
        return original(self, #selector(NSObject.value(forKey:)), key as NSString)
      }
    }
  }

  extension RunnerTests {
    @MainActor
    private func withWindowFrameIssueOnApp<T>(
      _ description: String,
      body: (IssueRecordingWindowFixture) throws -> T
    ) throws -> T {
      app.launch()
      defer { app.terminate() }
      XCTAssertTrue(app.windows.firstMatch.waitForFixtureExistence(timeout: appExistenceTimeout))
      let window = IssueRecordingWindowFixture(test: self, issueDescription: description)
      let selector = #selector(NSObject.value(forKey:))
      let method = try XCTUnwrap(class_getInstanceMethod(XCUIApplication.self, selector))
      let replacement = try XCTUnwrap(
        class_getInstanceMethod(ObservedScreenWindowSwizzle.self, selector)
      )
      ObservedScreenWindowProbe.targetApp = app
      ObservedScreenWindowProbe.query = IssueRecordingWindowsQueryFixture(window: window)
      ObservedScreenWindowProbe.originalValueForKey = method_setImplementation(
        method,
        method_getImplementation(replacement)
      )
      defer {
        if let original = ObservedScreenWindowProbe.originalValueForKey {
          method_setImplementation(method, original)
        }
        ObservedScreenWindowProbe.originalValueForKey = nil
        ObservedScreenWindowProbe.query = nil
        ObservedScreenWindowProbe.targetApp = nil
      }
      return try body(window)
    }

    @MainActor
    func testObservedScreenCaptureContainsTransientAppExitWindowIssueAndFallsBackToSpringboard() throws {
      let failuresBefore = currentXCTestFailureCount()
      let (outcome, frameReads) = try withWindowFrameIssueOnApp(
        "Failed to get matching snapshot: Lost connection to the application (pid 3688)."
      ) { window in
        (captureObservedScreen(app: app, litPanel: nil), window.frameReadCount)
      }
      XCTAssertEqual(frameReads, 1, "the window lookup must reach the failing frame read")
      XCTAssertFalse(
        didRecordXCTestFailure(since: failuresBefore),
        "a transient app-exit window issue must not escape to XCTest and end testCommand"
      )
      switch outcome {
      case .success(let captured):
        XCTAssertGreaterThan(captured.pixelWidth, 0)
        XCTAssertGreaterThan(captured.pixelHeight, 0)
      case .failure(let failure):
        XCTFail("expected SpringBoard fallback after unresolved app window, got \(failure)")
      }
    }

    @MainActor
    func testObservedScreenCaptureReRecordsHungQueryWithoutFallingBackToSpringboard() throws {
      let hungIssue = "Failed to get matching snapshot: Timed out while evaluating UI query."
      let options = XCTExpectedFailure.Options()
      var observed = 0
      options.issueMatcher = { issue in
        guard issue.compactDescription == hungIssue else { return false }
        observed += 1
        return true
      }
      var outcome: Result<CapturedAppScreen, RunnerAppScreenCaptureFailure>?
      var frameReads = 0
      XCTExpectFailure("Hung query must keep reaching XCTest for non-recording callers", options: options) {
        let result = try? withWindowFrameIssueOnApp(hungIssue) { window in
          (captureObservedScreen(app: app, litPanel: nil), window.frameReadCount)
        }
        outcome = result?.0
        frameReads = result?.1 ?? 0
      }
      XCTAssertEqual(frameReads, 1)
      XCTAssertEqual(observed, 1, "a hung query must still reach record(_:) once")
      guard case .failure(.unresolvedScreen) = outcome else {
        return XCTFail("a hung query must refuse as unresolvedScreen instead of falling back: \(String(describing: outcome))")
      }
    }

    /// The no-session-app and not-running-app cases both reach the resolver as an unresolved window,
    /// and the capture is still owed a display: the home screen owns one (#2728).
    func testObservedScreenCaptureAsksTheSystemSurfaceWhenTheSessionWindowIsUnresolved() {
      var askedSystemSurface = false
      let outcome = selectObservedScreenCapture(
        resolving: { .failure(.unresolvedWindow) },
        fallingBack: {
          askedSystemSurface = true
          return .failure(.unrenderableImage)
        }
      )
      XCTAssertTrue(askedSystemSurface, "an unresolved window has to move the question on")
      guard case .failure(let systemAnswer) = outcome else {
        return XCTFail("the system surface refused, so a refusal is what the caller must get")
      }
      XCTAssertEqual(
        systemAnswer.wireCode,
        "APP_SCREEN_CAPTURE_UNRENDERABLE",
        "the system surface's answer is the answer, not the session app's"
      )
    }

    /// A window that resolved and then refused to name its display is the failure the host has to
    /// see; asking a second process would replace a real refusal with an unrelated capture.
    func testObservedScreenCaptureReportsADisplayRefusalWithoutAskingTheSystemSurface() {
      var askedSystemSurface = false
      let outcome = selectObservedScreenCapture(
        resolving: { .failure(.unresolvedScreen) },
        fallingBack: {
          askedSystemSurface = true
          return .failure(.unrenderableImage)
        }
      )
      XCTAssertFalse(askedSystemSurface, "only an unresolved window may reach the system surface")
      guard case .failure(let refusal) = outcome else {
        return XCTFail("a display that refused must not become a capture")
      }
      XCTAssertEqual(refusal.wireCode, "APP_SCREEN_UNRESOLVED")
    }

    /// A requested app whose windows are all on the dark panel is refused: the system surface would
    /// answer with a capture of a different app.
    func testObservedScreenCaptureRefusesAnAppOffTheLitPanelWithoutAskingTheSystemSurface() {
      var askedSystemSurface = false
      let outcome = selectObservedScreenCapture(
        resolving: { .failure(RunnerAppScreenCaptureFailure(.offLitPanel)) },
        fallingBack: {
          askedSystemSurface = true
          return .failure(.unrenderableImage)
        }
      )
      XCTAssertFalse(askedSystemSurface)
      guard case .failure(let refusal) = outcome else {
        return XCTFail("an app off the lit panel must not become a capture")
      }
      XCTAssertEqual(refusal, .offLitPanel)
    }

    func testObservedScreenCaptureKeepsTheSessionAppCaptureItResolved() {
      var askedSystemSurface = false
      let captured = CapturedAppScreen(
        image: UIImage(),
        displayID: 3,
        pixelWidth: 2852,
        pixelHeight: 2006,
        pixelsPerPoint: 3
      )
      let outcome = selectObservedScreenCapture(
        resolving: { .success(captured) },
        fallingBack: {
          askedSystemSurface = true
          return .failure(.unresolvedWindow)
        }
      )
      XCTAssertFalse(askedSystemSurface, "a resolved app is never second-guessed")
      XCTAssertEqual(try? outcome.get().displayID, 3)
    }
  }
#endif
