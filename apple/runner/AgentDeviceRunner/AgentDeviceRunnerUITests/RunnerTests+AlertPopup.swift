import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  /// Reads a popup from one snapshot of its window. Every live read costs as much as the whole screen
  /// behind the popup, so a read per element outlasts the command on a long list (#2905).
  func readAlertPopup(in window: XCUIElement, deadline: Date) throws -> AlertPopup {
    AlertPopup(window: alertSurfaceNode(try readAlertSnapshot(of: window, deadline: deadline)))
  }

  /// Chooses from the snapshot and resolves only the chosen button to a live element: the only one with
  /// its type and label in the window or, when the screen behind has a twin, the one at its frame. A
  /// snapshot frame can differ from a live one in its last digits, and on a foldable in orientation, so
  /// the tap and the final check use the live frame.
  func chooseAlertPopupButton(
    _ popup: AlertPopup, in window: XCUIElement, action: String, deadline: Date
  ) throws -> AlertButtonSelection {
    let enabled = popup.actions.filter(\.isEnabled)
    let labels = enabled.map(\.trimmedLabel)
    switch RunnerAlertButtonChoice.choice(for: labels, action: action) {
    case .unrecognized: return .refused(ambiguous: false, labels: labels)
    case .ambiguous: return .refused(ambiguous: true, labels: labels)
    case .chosen(let index):
      let chosen = enabled[index]
      guard let type = actionableTypes.first(where: { elementTypeName($0) == chosen.type }) else { break }
      let candidates = try readModalElements(deadline: deadline) {
        window.descendants(matching: type).matching(NSPredicate(format: "label == %@", chosen.label))
          .allElementsBoundByIndex
      }
      let expected = candidates.count == 1 ? nil : SnapshotContentTranslation.screenSpaceFrame(
        chosen.frame, windowFrame: try readModalValue(deadline: deadline) { window.frame }
      )
      for candidate in candidates {
        let (isEnabled, frame) = try readModalValue(deadline: deadline) { (candidate.isEnabled, candidate.frame) }
        // One point is less than any control, so a match cannot name a neighbour.
        let isExpected = expected.map {
          frame.insetBy(dx: -1, dy: -1).contains($0) && $0.insetBy(dx: -1, dy: -1).contains(frame)
        } ?? true
        guard isEnabled, isExpected else { continue }
        return .labeledButton(
          candidate, label: labels[index], acquiredFrame: frame, presentation: popup.presentation
        )
      }
    }
    throw AlertChangedBeforeTap()
  }
}
