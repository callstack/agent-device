import CoreGraphics
import XCTest
@testable import AgentDeviceSnapshotPresentation

/// The labeled accept/dismiss acquisition's rules (#5793): one snapshot read reports an alert's
/// buttons, and these rules answer the choice from that one report. The recorded corpus replays
/// the rules on real SpringBoard and Safari trees; the synthetic cases pin the filter, the twin
/// collapse and the order the choice reads.
final class AlertButtonAcquisitionTests: XCTestCase {
  /// The positive control for the corpus replay: within each recording's resolved blocking modal,
  /// the reported button read answers exactly the buttons the presentation rules name. Chrome
  /// buttons outside the surface — the Home Screen's, Safari's toolbar — are not in the scope the
  /// acquisition reads, and the replay scopes the same way.
  func testRecordedBlockingModalsReportTheButtonsThePresentationRulesName() throws {
    let recordings = try recordedAlertSurfaces()
    let withModal = recordings.filter { $0.recorded.expect["blockingSystemModal"] != nil }
    XCTAssertFalse(withModal.isEmpty, "the corpus must cover a blocking modal for this replay to mean anything")
    for (name, recorded) in withModal {
      let root = RecordedAlertSurface.tree(recorded.honorModal)
      let surfaces = AlertSurface.candidates(in: root, source: .blockingSystemModal, viewport: root.frame)
      let expected = try XCTUnwrap(recorded.expect["blockingSystemModal"], name)
      let reports = surfaces.flatMap { buttonReports(in: $0) }
      let labels = AlertButtonAcquisition.enabledButtons(from: reports)
        .map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) }
      XCTAssertEqual(labels, expected.buttons, "\(name): the reported read answers the modal's buttons")
    }
  }

  /// A button that is not enabled never enters the choice, and the enabled buttons keep the read's
  /// order: the choice's labels are the reports' labels in order.
  func testDisabledButtonsAreExcludedAndEnabledKeepReadOrder() {
    let reports = [
      AlertButtonReport(label: "Limit Access", frame: Self.frame(0), isEnabled: true),
      AlertButtonReport(label: "Don't Allow", frame: Self.frame(1), isEnabled: false),
      AlertButtonReport(label: "Allow Full Access", frame: Self.frame(2), isEnabled: true),
    ]
    XCTAssertEqual(
      AlertButtonAcquisition.enabledButtons(from: reports).map(\.label),
      ["Limit Access", "Allow Full Access"]
    )
  }

  /// The same control surfacing twice in one read counts once; a same-label button at another
  /// frame keeps its entry, because that duplicate is what makes the label ambiguous.
  func testTwinsCollapseAndSameLabelAtAnotherFrameStays() {
    let twin = Self.frame(3)
    let reports = [
      AlertButtonReport(label: "OK", frame: twin, isEnabled: true),
      AlertButtonReport(label: "OK", frame: twin, isEnabled: true),
      AlertButtonReport(label: "OK", frame: Self.frame(4), isEnabled: true),
      AlertButtonReport(label: "Cancel", frame: Self.frame(5), isEnabled: true),
    ]
    XCTAssertEqual(
      AlertButtonAcquisition.enabledButtons(from: reports).map(\.frame),
      [twin, Self.frame(4), Self.frame(5)]
    )
  }

  /// The twin identity is the raw label: padding is not yet the choice's business, so a padded
  /// label at the same frame is its own entry and the choice's trimmed labels read it as the
  /// duplicate it is.
  func testTheTwinIdentityIsTheRawLabel() {
    let frame = Self.frame(6)
    let reports = [
      AlertButtonReport(label: "OK", frame: frame, isEnabled: true),
      AlertButtonReport(label: " OK ", frame: frame, isEnabled: true),
    ]
    XCTAssertEqual(AlertButtonAcquisition.enabledButtons(from: reports).count, 2)
  }

  /// The reported read answers an empty alert with no buttons; the choice refuses from that, and
  /// the rules read nothing further.
  func testAnEmptyReportAnswersNoButtons() {
    XCTAssertTrue(AlertButtonAcquisition.enabledButtons(from: []).isEmpty)
  }

  /// Button-type nodes of one surface in read order, as one snapshot read reports them. The
  /// recordings predate the enabled fact, so every recorded button reports enabled.
  private func buttonReports(in surface: AlertSurfaceNode) -> [AlertButtonReport] {
    var reports: [AlertButtonReport] = []
    func collect(_ node: AlertSurfaceNode) {
      if node.type == "Button" {
        reports.append(AlertButtonReport(label: node.label, frame: node.frame, isEnabled: true))
      }
      node.children.forEach(collect)
    }
    collect(surface)
    return reports
  }

  private static func frame(_ origin: CGFloat) -> CGRect {
    CGRect(x: 10 * origin, y: 20 * origin, width: 100, height: 44)
  }
}
