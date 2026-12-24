import Foundation
import XCTest

@testable import AgentDeviceMacOSHelper

final class CheckedStateTests: XCTestCase {
  func testCheckableRolesReportTheirNumericValue() {
    for role in ["AXCheckBox", "AXRadioButton"] {
      XCTAssertEqual(checkedState(role: role, subrole: nil, value: 1), true, role)
      XCTAssertEqual(checkedState(role: role, subrole: nil, value: 0), false, role)
    }
  }

  func testSwitchIsCheckableThroughItsSubrole() {
    XCTAssertEqual(checkedState(role: "AXButton", subrole: "AXSwitch", value: 1), true)
    XCTAssertEqual(checkedState(role: "AXButton", subrole: "AXSwitch", value: 0), false)
    XCTAssertNil(checkedState(role: "AXButton", subrole: nil, value: 1))
  }

  func testMixedAndMissingValuesStayAbsent() {
    XCTAssertNil(checkedState(role: "AXCheckBox", subrole: nil, value: 2))
    XCTAssertNil(checkedState(role: "AXCheckBox", subrole: nil, value: nil))
  }

  func testOtherRolesWithNumericValuesAreNotCheckable() {
    XCTAssertNil(checkedState(role: "AXSlider", subrole: nil, value: 1))
    XCTAssertNil(checkedState(role: nil, subrole: nil, value: 1))
  }
}
