import CoreGraphics
import XCTest
@testable import AgentDeviceSnapshotPresentation

final class AlertPopupTests: XCTestCase {
  private let screen = CGRect(x: 0, y: 0, width: 402, height: 874)

  private func node(
    _ type: String, _ label: String = "", x: CGFloat = 0, isEnabled: Bool = true, _ children: [AlertSurfaceNode] = []
  ) -> AlertSurfaceNode {
    AlertSurfaceNode(
      type: type, identifier: "", label: label, frame: screen.offsetBy(dx: x, dy: 0), isEnabled: isEnabled, children: children
    )
  }

  func testAPopupReadsWithoutTheScreenBehindIt() {
    let behind = node("Other", "", [node("StaticText", "Inbox"), node("Button", "Cancel")])
    let popup = AlertPopup(window: node("Window", "", [behind, node("Other", "", [
      node("Other", "dismiss popup"),
      node("Button", "Delete", isEnabled: false, [node("StaticText", "Delete")]),
      node("Button", "Delete", isEnabled: false),
      node("Button", "Later", x: 1000),
      AlertSurfaceNode(type: "ScrollView", identifier: "", label: "", frame: CGRect(x: 0, y: 0, width: 402, height: 100), children: [
        node("Button", "Below the fold", [node("StaticText", "Below the fold")]),
      ]),
      node("StaticText", "Delete this draft?"),
    ])]))
    XCTAssertEqual(popup.title, "Delete this draft?")
    XCTAssertEqual(popup.actions.map(\.label), ["Delete"], "a mirrored button counts once, and one off screen or scrolled out is no action")
    XCTAssertEqual(popup.actions.map(\.isEnabled), [false])
    XCTAssertFalse(popup.presentation.content.contains("Inbox"))
  }

  /// XCTest leaves the sheet and its dismiss region out of the snapshot.
  func testADialogInFrontOfAPopupReadsAsTheWholeWindow() {
    let popup = AlertPopup(window: node("Window", "", [node("StaticText", "Discard changes?"), node("Button", "Discard")]))
    XCTAssertEqual(popup.title, "Discard changes?")
    XCTAssertEqual(popup.actions.map(\.label), ["Discard"])
  }

  func testATitleFallsBackToTheSurfaceLabelThenToOtherCopy() {
    let button = node("Button", "OK", [node("StaticText", "OK")])
    XCTAssertEqual(AlertPopup(window: node("Window", "Sort items", [node("Other", "Hint"), button])).title, "Sort items")
    XCTAssertEqual(AlertPopup(window: node("Window", "", [node("NavigationBar", "Bar"), node("Other", "Hint"), button])).title, "Hint")
    XCTAssertEqual(AlertPopup(window: node("Window", "", [node("Other", "Tab Bar"), button])).title, "Alert")
  }
}
