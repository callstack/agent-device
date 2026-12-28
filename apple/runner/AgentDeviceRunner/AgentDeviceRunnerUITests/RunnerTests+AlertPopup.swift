import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  /// Reads a popup from one snapshot of its window. Every live read costs as much as the whole screen
  /// behind the popup, so a read per element outlasts the command on a long list (#2905).
  func readAlertPopup(in window: XCUIElement, deadline: Date) throws -> AlertPopup {
    AlertPopup(window: alertSurfaceNode(try readAlertSnapshot(of: window, deadline: deadline)))
  }

  /// Chooses from the snapshot and resolves only the chosen button to a live element: the enabled one
  /// at the frame the snapshot reported.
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
      guard let type = actionableTypes.first(where: { elementTypeName($0) == chosen.type }),
        let button = try readModalElements(deadline: deadline, {
          window.descendants(matching: type).matching(NSPredicate(format: "label == %@", chosen.label))
            .allElementsBoundByIndex
        }).first(where: { candidate in
          try readModalValue(deadline: deadline) { candidate.isEnabled && candidate.frame == chosen.frame }
        })
      else { throw AlertChangedBeforeTap() }
      return .labeledButton(
        button, label: labels[index], acquiredFrame: chosen.frame, presentation: popup.presentation
      )
    }
  }
}
