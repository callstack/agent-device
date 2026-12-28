import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  /// Reads a popup from one snapshot of its window. Every live read costs as much as the whole screen
  /// behind the popup, so a read per element outlasts the command on a long list (#2905).
  func readAlertPopup(in window: XCUIElement, deadline: Date) throws -> AlertPopup {
    AlertPopup(window: alertSurfaceNode(try readAlertSnapshot(of: window, deadline: deadline)))
  }

  /// Chooses from the snapshot and resolves only the chosen button to a live element. The query matches
  /// the frame too: a query that also matches twins on the screen behind reads all of them each time the
  /// element is used. The snapshot and the query read a frame in one space, but its last digits can
  /// differ. The tap and the final check use the live frame.
  func chooseAlertPopupButton(
    _ popup: AlertPopup, in window: XCUIElement, action: String, deadline: Date
  ) throws -> AlertButtonSelection {
    let enabled = popup.actions.filter(\.isEnabled)
    let labels = enabled.map(\.trimmedLabel)
    let choice = RunnerAlertButtonChoice.choice(for: labels, action: action)
    guard case .chosen(let index) = choice else {
      return .refused(ambiguous: choice == .ambiguous, labels: labels)
    }
    let chosen = enabled[index]
    let isChosen = NSPredicate { object, _ in
      guard let node = object as? XCUIElementAttributes, node.label == chosen.label else { return false }
      // One point is less than any control, so a match cannot name a neighbour.
      return node.frame.insetBy(dx: -1, dy: -1).contains(chosen.frame)
        && chosen.frame.insetBy(dx: -1, dy: -1).contains(node.frame)
    }
    guard let type = actionableTypes.first(where: { elementTypeName($0) == chosen.type }),
      let button = try readModalElements(deadline: deadline, {
        window.descendants(matching: type).matching(isChosen).allElementsBoundByIndex
      }).first
    else { throw AlertChangedBeforeTap() }
    let frame = try readModalValue(deadline: deadline) { button.frame }
    return .labeledButton(button, label: labels[index], acquiredFrame: frame, presentation: popup.presentation)
  }
}
