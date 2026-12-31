import XCTest

enum RunnerSurfacePolicy: String {
  case none
  case appWindows = "app-windows"
  case observedScreen = "observed-screen"
  case resolvedModal = "resolved-modal"
}

extension CommandType {
  var surfacePolicy: RunnerSurfacePolicy {
    switch self {
    case .mouseClick, .remotePress, .desktopScroll, .snapshotBridge, .home, .rotate,
      .actionButton, .volumeUp, .volumeDown, .lockScreen, .unlockScreen, .keyboardReturn,
      .keyboardPress, .recordStop, .status, .uptime, .appState, .touchReceiver, .pasteboardWrite, .activate, .terminate,
      .targetReset, .idleStop, .shutdown, .voiceover:
      return .none
    case .tap, .longPress, .drag, .type, .swipe, .scroll, .findText, .querySelector, .readText,
      .snapshot, .accessibilityAudit, .backInApp, .gesture, .gestureViewport, .appSwitcher,
      .keyboardDismiss, .keyboardStatus, .sequence:
      return .appWindows
    case .screenshot, .recordStart:
      return .observedScreen
    case .alert:
      return .resolvedModal
    }
  }
}

extension RunnerTests {
  @MainActor
  func prepareCommandSurface(command: Command, app: XCUIApplication) -> RunnerAppScreenCaptureFailure? {
    switch command.command.surfacePolicy {
    case .appWindows:
      return bookRequestLitPanelSurface(app: app)
    case .none, .observedScreen, .resolvedModal:
      return nil
    }
  }
}
