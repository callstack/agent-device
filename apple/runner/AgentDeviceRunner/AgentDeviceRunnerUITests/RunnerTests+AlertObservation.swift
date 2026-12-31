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

  /// The one refusal for an alert `accept` or `dismiss` that stopped before any button was pressed.
  /// `cause` completes `alert <action> ...`; a refusal that already carries its own message and
  /// hint passes them through `refusal`.
  func alertNotActivatedResponse(
    cause: String,
    action: String,
    refusal: ErrorPayload? = nil
  ) -> Response {
    Response(ok: false, error: ErrorPayload(
      code: RunnerWireErrorCode.alertNotActivated,
      message: refusal?.message ?? "alert \(action) \(cause)",
      hint: refusal?.hint ?? RunnerTests.alertNoButtonActivatedHint
    ))
  }

  func alertVerificationResponse(
    _ verification: RunnerAlertVerification,
    action: String
  ) -> Response {
    switch verification {
    case .disappeared, .presentationChanged:
      return Response(ok: true, data: DataPayload(message: action == "accept" ? "accepted" : "dismissed"))
    case .timedOut, .unconfirmed:
      let code = verification == .timedOut
        ? RunnerWireErrorCode.alertDeadlineExceeded
        : RunnerWireErrorCode.alertConfirmationUnavailable
      let message = verification == .timedOut
        ? "alert \(action) exhausted its deadline"
        : "alert \(action) could not read the alert presentation"
      return Response(ok: false, error: ErrorPayload(
        code: code,
        message: message,
        hint: "The button was activated once. Inspect the current alert before deciding on another action.",
        alertButtonActivated: true
      ))
    }
  }
}
