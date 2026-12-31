import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  func captureAlertPresentation(_ element: XCUIElement) -> AlertSurfacePresentation? {
    var presentation: AlertSurfacePresentation?
    _ = RunnerObjCExceptionCatcher.catchException {
      guard let snapshot = try? element.snapshot() else { return }
      presentation = AlertSurface.presentation(of: self.alertSurfaceNode(snapshot))
    }
    return presentation
  }

  func observeAlert(
    in ownerApp: XCUIApplication,
    source: AlertSurfaceSource,
    observesApplicationRoot: Bool,
    deadline: Date
  ) -> RunnerAlertObservation {
    guard Date() < deadline else { return .deadlineExceeded }
    var observation = RunnerAlertObservation.unavailable
    _ = RunnerObjCExceptionCatcher.catchException {
      switch ownerApp.state {
      case .notRunning:
        observation = .absent
        return
      case .runningForeground, .runningBackground:
        break
#if !os(macOS)
      case .runningBackgroundSuspended:
        break
#endif
      case .unknown:
        return
      @unknown default:
        return
      }
      guard Date() < deadline, let snapshot = try? ownerApp.snapshot(),
            !snapshot.children.isEmpty, !snapshot.frame.isNull, !snapshot.frame.isEmpty else { return }
      let root = self.alertSurfaceNode(snapshot)
      if observesApplicationRoot {
        observation = .visible(AlertSurface.presentation(of: root))
        return
      }
      let candidates = AlertSurface.candidates(in: root, source: source, viewport: root.frame)
      guard candidates.count <= 1 else { return }
      observation = candidates.first.map { .visible(AlertSurface.presentation(of: $0)) } ?? .absent
    }
    return Date() < deadline ? observation : .deadlineExceeded
  }

  /// The tree the alert rules read. The shared element-type table names an alert and a sheet, so the
  /// rules read the same name a snapshot publishes for the same node (#4657).
  func alertSurfaceNode(_ snapshot: XCUIElementSnapshot) -> AlertSurfaceNode {
    AlertSurfaceNode(
      type: elementTypeName(snapshot.elementType),
      identifier: snapshot.identifier,
      label: snapshot.label,
      frame: snapshot.frame,
      isEnabled: snapshot.isEnabled,
      children: snapshot.children.map { alertSurfaceNode($0) }
    )
  }

  private struct AlertFailure {
    let code: String
    let message: String
  }

  /// The failure an unfinished verification names, or nil when the verification completed. Only an
  /// activated attempt publishes the two post-press codes; every exit before the one activation
  /// publishes `ALERT_NOT_ACTIVATED`, so callers branch on the dispatch disclosure instead of prose.
  private func alertFailure(
    _ verification: RunnerAlertVerification,
    action: String,
    activated: Bool
  ) -> AlertFailure? {
    switch verification {
    case .disappeared, .presentationChanged:
      return nil
    case .timedOut:
      return AlertFailure(
        code: activated
          ? RunnerWireErrorCode.alertDeadlineExceeded
          : RunnerWireErrorCode.alertNotActivated,
        message: "alert \(action) exhausted its deadline"
      )
    case .unconfirmed:
      return AlertFailure(
        code: activated
          ? RunnerWireErrorCode.alertConfirmationUnavailable
          : RunnerWireErrorCode.alertNotActivated,
        message: "alert \(action) could not read the alert presentation"
      )
    }
  }

  func alertVerificationResponse(
    _ verification: RunnerAlertVerification,
    action: String,
    activated: Bool
  ) -> Response {
    guard let failure = alertFailure(verification, action: action, activated: activated) else {
      return Response(ok: true, data: DataPayload(message: action == "accept" ? "accepted" : "dismissed"))
    }
    return Response(ok: false, error: ErrorPayload(
      code: failure.code,
      message: failure.message,
      hint: activated
        ? "The button was activated once. Inspect the current alert before deciding on another action."
        : RunnerTests.alertNoButtonActivatedHint
    ))
  }
}
