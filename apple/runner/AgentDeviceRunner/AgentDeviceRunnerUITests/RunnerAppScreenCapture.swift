import XCTest
#if canImport(UIKit)
import UIKit
#endif

/// One capture of the display that actually hosts the target app, with the facts needed to read its
/// pixels without guessing a panel: which display was captured, how many pixels the encoded image
/// holds, and how many of them represent one point.
struct CapturedAppScreen {
  let image: RunnerImage
  let displayID: UInt
  let pixelWidth: Int
  let pixelHeight: Int
  let pixelsPerPoint: Double
}

/// Why the runner could not name the display hosting the target app. Carried as a reason code
/// rather than as message text so a required capture can fail closed with a code the host keys on,
/// and an optional observation can report "unknown" without parsing a sentence (#2728).
enum RunnerAppScreenCaptureFailure: Error {
  case unresolvedWindow
  case unresolvedScreen
  /// The lit-panel booking found no window and XCTest recorded an issue during that walk, so the
  /// answer is an unread window list, not an app without windows (#5023).
  case unreadableWindows
  case unrenderableImage
  case offLitPanel

  init(_ failure: RunnerApplicationScreenFailure) {
    switch failure {
    case .unresolvedWindow:
      self = .unresolvedWindow
    case .offLitPanel:
      self = .offLitPanel
    default:
      self = .unresolvedScreen
    }
  }

  /// The refusal as a runner reply.
  var response: Response {
    Response(ok: false, error: ErrorPayload(code: wireCode, message: message, hint: hint))
  }

  /// The wire code for this refusal, from the `RunnerWireErrorCode` table. Unreadable windows
  /// share `APP_SCREEN_UNRESOLVED` and differ only in their message and hint.
  var wireCode: String {
    switch self {
    case .unresolvedWindow:
      return RunnerTests.RunnerWireErrorCode.appScreenWindowUnresolved
    case .unresolvedScreen, .unreadableWindows:
      return RunnerTests.RunnerWireErrorCode.appScreenUnresolved
    case .unrenderableImage:
      return RunnerTests.RunnerWireErrorCode.appScreenCaptureUnrenderable
    case .offLitPanel:
      return RunnerTests.RunnerWireErrorCode.appScreenOffLitPanel
    }
  }

  var message: String {
    switch self {
    case .unresolvedWindow:
      return "No app window resolved, so no display could be named."
    case .unresolvedScreen:
      return "The resolved app window did not report the display it is shown on."
    case .unreadableWindows:
      return "XCTest recorded an issue while reading the target app's windows on the lit panel, so they could not be read."
    case .unrenderableImage:
      return "The resolved display handed back an image that could not be drawn upright."
    case .offLitPanel:
      return "Every window of the target app is on the panel the host reports as dark."
    }
  }

  var hint: String {
    switch self {
    case .unresolvedWindow:
      return "The runner follows the display that owns the target app's window, and a capture also asks the system surface; runner.log names the window frame and the query answer it refused."
    case .unresolvedScreen:
      return "Retry the capture. If it persists, the XCTest runtime is not reporting the window's display; runner.log names the window frame it resolved."
    case .unreadableWindows:
      return "The runner dispatched nothing. Retry the command: a window that closed during the read is gone on the next one. If it repeats on this screen, XCTest is likely rejecting a deep accessibility tree; runner.log names the issue before AGENT_DEVICE_RUNNER_LIT_PANEL_WINDOW_UNREAD."
    case .unrenderableImage:
      return "Retry the capture. The display was resolved, so this is the capture itself failing, not a panel question."
    case .offLitPanel:
      return "Unfold or fold the device so the target app is on the lit panel, or bring it forward there; runner.log names the panel in AGENT_DEVICE_RUNNER_LIT_PANEL_WINDOW."
    }
  }
}

extension RunnerTests {
  /// The target rule, kept apart from the two queries so the rule itself is testable: an unresolved
  /// window asks the system surface, and nothing else does.
  func selectObservedScreenCapture(
    resolving: () -> Result<CapturedAppScreen, RunnerAppScreenCaptureFailure>,
    fallingBack: () -> Result<CapturedAppScreen, RunnerAppScreenCaptureFailure>
  ) -> Result<CapturedAppScreen, RunnerAppScreenCaptureFailure> {
    let outcome = resolving()
    if case .failure(.unresolvedWindow) = outcome {
      return fallingBack()
    }
    return outcome
  }
}

#if canImport(UIKit) && os(iOS)
extension RunnerTests {
  /// Captures the display hosting `app` instead of `XCUIScreen.main`.
  ///
  /// On a foldable, `XCUIScreen.main` names one fixed panel while the app can be on the other, and
  /// the panel that is dark still answers with a valid PNG of black — a capture that looks like
  /// evidence and proves nothing. The window's own screen is the only source that follows the app,
  /// and on a panel the system presents turned it hands back an image whose buffer is sideways, so
  /// the pixels are redrawn upright at that image's own logical size and scale before anyone
  /// encodes or compares them (#2728).
  ///
  /// Never activates `app`: an observation must not change which app is foregrounded just to get a
  /// screen, so the caller passes the app context it already intends to observe.
  ///
  /// `litPanel` is the panel the request named; nil keeps the app's first window.
  func captureResolvedAppScreen(
    app: XCUIApplication,
    litPanel: RunnerLitPanel?
  ) -> Result<CapturedAppScreen, RunnerAppScreenCaptureFailure> {
    var outcome: Result<CapturedAppScreen, RunnerAppScreenCaptureFailure> = .failure(
      .unresolvedScreen
    )
    let capture = {
      outcome = self.resolveCapturedAppScreen(app: app, litPanel: litPanel)
    }
    if Thread.isMainThread {
      capture()
    } else {
      DispatchQueue.main.sync(execute: capture)
    }
    return outcome
  }

  /// Captures the display a caller should observe, asking `app` first and the system surface second.
  ///
  /// A capture with no session app, or with one that is not running, still has a window on screen:
  /// the home screen is SpringBoard's window, and its panel is the lit one. Asking the system surface
  /// keeps that capture honest — it names a display a window actually occupies instead of reaching
  /// for `XCUIScreen.main`, which on a foldable is one fixed panel whether or not it is dark (#2728).
  ///
  /// Only an unresolved *window* moves on to the system surface. A window that resolved and then
  /// refused to name its display is the failure the host has to see, and no second question about a
  /// different process should bury it.
  func captureObservedScreen(app: XCUIApplication, litPanel: RunnerLitPanel?) -> Result<
    CapturedAppScreen, RunnerAppScreenCaptureFailure
  > {
    selectObservedScreenCapture(
      resolving: { captureResolvedAppScreen(app: app, litPanel: litPanel) },
      fallingBack: { captureResolvedAppScreen(app: springboard, litPanel: litPanel) }
    )
  }

  /// Resolves the display hosting `app` with its XCTest issues held. Checking `exists` before
  /// `frame` cannot close the race when `app` exits or crashes between those two IPCs: XCTest
  /// reports `Lost connection to the application` through `record(_:)` rather than an exception,
  /// which would end `testCommand` when the main-thread block returned. Transient window and
  /// process-exit issues fail closed to the bridge's refusal so `captureObservedScreen` can fall
  /// back to the system surface without killing the runner; hung-query issues are re-recorded so
  /// command callers keep seeing them unless an outer scope (such as `recording_frame`) contains
  /// them.
  private func resolveCapturedAppScreen(
    app: XCUIApplication,
    litPanel: RunnerLitPanel?
  ) -> Result<CapturedAppScreen, RunnerAppScreenCaptureFailure> {
    var screen: AnyObject?
    var displayID: UInt = 0
    var resolution: RunnerApplicationScreenFailure = .unresolvedScreen
    var resolved = false
    let held = holdingRecordedIssues {
      // A non-running target app has no window, and querying `windows.firstMatch.exists` on it
      // makes XCTest retry for ~2s — outliving the 1s `recording_frame` slice on every tick after
      // the app exits, dropping every frame and holding the main thread busy.
      if app !== springboard {
        let state = app.state
        if state == .notRunning || state == .unknown {
          resolution = .unresolvedWindow
          return
        }
      }
      if let litPanel {
        var window: AnyObject?
        var frame = CGRect.null
        resolution = RunnerResolveLitPanelWindow(app, litPanel, &window, &frame, &screen)
        resolved = resolution == .none
        displayID = litPanel.displayID
      } else {
        resolved = RunnerResolveApplicationScreen(app, &screen, &displayID, &resolution)
      }
    }
    for issue in held.issues {
      NSLog("AGENT_DEVICE_RUNNER_APP_SCREEN_ISSUE=%@", issue.compactDescription)
    }
    let hung = held.issues.filter { Self.isHungQueryIssueDescription($0.compactDescription) }
    hung.forEach { record($0) }
    guard hung.isEmpty, held.exceptionMessage == nil else {
      return .failure(.unresolvedScreen)
    }
    guard resolved,
      let captureScreen = screen as? XCUIScreen
    else {
      return .failure(RunnerAppScreenCaptureFailure(resolution))
    }
    return Self.capturedScreen(captureScreen, displayID: displayID)
  }

  /// Samples the same sole-screen route that synthesized gestures use when the app tree refuses
  /// its window. On an iPad the route opens only while the app provably fills its sole screen, so
  /// a windowed app keeps refusing instead of sampling the wrong frame.
  func captureSoleAppScreen(app: XCUIApplication) -> Result<CapturedAppScreen, RunnerAppScreenCaptureFailure> {
    var screen: AnyObject?
    var displayID: UInt = 0
    guard RunnerResolveSoleScreen(app, &screen, &displayID) == nil,
      let captureScreen = screen as? XCUIScreen
    else {
      return .failure(.unresolvedScreen)
    }
    return Self.capturedScreen(captureScreen, displayID: displayID)
  }

  private static func capturedScreen(
    _ captureScreen: XCUIScreen,
    displayID: UInt
  ) -> Result<CapturedAppScreen, RunnerAppScreenCaptureFailure> {
    let image = captureScreen.screenshot().image
    guard let upright = runnerUprightCaptureImage(image) else {
      return .failure(.unrenderableImage)
    }
    // A scale that is not a finite positive number cannot be reported to a host that divides by it,
    // and cannot be drawn at, so the capture is refused rather than encoded with a value JSON cannot
    // carry (#2728).
    guard upright.scale.isFinite, upright.scale > 0 else {
      return .failure(.unrenderableImage)
    }
    guard let cgImage = runnerCGImage(from: upright) else {
      return .failure(.unrenderableImage)
    }
    // A zero-pixel image is a capture that did not happen, not a tiny one. Refusing it here — at the
    // type that owns the fact — keeps a required consumer (a recording sizing its writer from this
    // frame) from mistaking it for a usable frame and falling back to an untyped error (#2728).
    guard cgImage.width > 0, cgImage.height > 0 else {
      return .failure(.unrenderableImage)
    }
    return .success(
      CapturedAppScreen(
        image: upright,
        displayID: displayID,
        pixelWidth: cgImage.width,
        pixelHeight: cgImage.height,
        pixelsPerPoint: Double(upright.scale)
      )
    )
  }

  /// Redraws a turned capture so its encoded rows run the way the panel is presented, and leaves an
  /// already-upright capture untouched so a single-panel capture keeps the exact bytes it produced
  /// before panels existed. The draw box is the image's own oriented logical size and the renderer's
  /// scale is the image's own scale: neither comes from a nominal panel size, and the one-pixel
  /// difference between what XCTest hands back and what CoreDevice calls the panel is preserved
  /// rather than stretched away (#2728).
  private static func runnerUprightCaptureImage(_ image: UIImage) -> UIImage? {
    if image.imageOrientation == .up {
      return image
    }
    guard image.size.width > 0, image.size.height > 0, image.scale.isFinite, image.scale > 0 else {
      return nil
    }
    let format = UIGraphicsImageRendererFormat()
    format.scale = image.scale
    let renderer = UIGraphicsImageRenderer(size: image.size, format: format)
    return renderer.image { _ in
      image.draw(in: CGRect(origin: .zero, size: image.size))
    }
  }
}
#endif
