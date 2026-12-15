import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS) && targetEnvironment(simulator)
extension RunnerTests {
  func testUnavailableKeyboardFallsBackToTheXCTestClearRoute() {
    let keys = Self.simulatorClearKeys { _ in nil }
    var events: [String] = []
    func pass(focused: Bool) -> String? {
      keys.send(focused: focused, selectAll: { events.append("select") }, delete: { events.append("delete") })
    }
    XCTAssertNil(pass(focused: true))
    XCTAssertEqual(pass(focused: false), "focus-lost")
    XCTAssertEqual(events, ["select", "delete"])
  }

  func testUnavailableKeyboardStopsWhenTheFieldResignsOnDelete() {
    let keys = Self.simulatorClearKeys { _ in nil }
    for resignOn in [1, 4] {
      var deletes = 0
      var focused = true
      var value = "original"
      XCTAssertThrowsError(try Self.clearUntilEmpty(
        clearOnce: {
          let failure = keys.send(focused: focused, selectAll: {}, delete: {
            deletes += 1
            if deletes == resignOn {
              if resignOn == 1 { value = "" }
              focused = false
            }
          })
          return failure == nil ? .posted : .stop
        },
        read: {
          try keys.checkFocus(focused)
          return .text(value)
        }
      )) { XCTAssertTrue($0 is ClearFocusLost) }
      XCTAssertEqual(deletes, resignOn)
    }
  }

  func testFailedHIDDeleteNeverRepeatsTheKeyThroughXCTest() {
    let keys = ClearKeys.simulatorHIDDelete { "dispatch failed" }
    let failure = keys.send(focused: true, selectAll: {}) { XCTFail("HID may already have sent key-down") }
    XCTAssertEqual(failure, "dispatch failed")
  }

  func testDeleteKeyGoesDownAndUpFromTheKeyboardSender() {
    var failure: NSString?
    let events = RunnerDeleteKeyDispatches(-1, &failure)

    XCTAssertNil(failure)
    XCTAssertEqual(events.map { $0["usage"]?.intValue }, [0x2A, 0x2A])
    XCTAssertEqual(events.map { $0["down"]?.boolValue }, [true, false])
    XCTAssertEqual(events.map { $0["sender"]?.uint64Value }, [42, 42])
  }

  func testDeleteKeySendsNothingWhenEitherEventCannotBeBuilt() {
    for failingEvent in 0..<2 {
      var failure: NSString?
      let events = RunnerDeleteKeyDispatches(failingEvent, &failure)

      XCTAssertNotNil(failure, "event \(failingEvent)")
      XCTAssertTrue(events.isEmpty, "event \(failingEvent): no key goes down that the press cannot release")
    }
  }

  func testKeyboardSenderIsTheKeyboardServiceOnNoDisplay() {
    // The iOS 27.0 iPhone 17 simulator lists one keyboard service, with no Transport or display.
    let services: [[String: Any]] = [
      ["PrimaryUsagePage": 13, "PrimaryUsage": 4, "displayUUID": "D1", "registryID": 5],
      ["PrimaryUsagePage": 1, "PrimaryUsage": 6, "registryID": 7],
      ["PrimaryUsagePage": 1, "PrimaryUsage": 6, "displayUUID": "D1", "registryID": 9],
    ]
    var sender: UInt64 = 0
    var description: NSString?

    let failure = RunnerKeyboardSelection(services, &sender, &description)

    XCTAssertNil(failure)
    XCTAssertEqual(sender, 7)
    XCTAssertTrue(description?.hasPrefix("registryID=7 Transport=<missing>") == true, description as String? ?? "nil")
  }

  func testMissingKeyboardServiceRefusesWithTheCandidateCounts() {
    var sender: UInt64 = 0
    var description: NSString?

    let failure = RunnerKeyboardSelection(
      [["PrimaryUsagePage": 13, "PrimaryUsage": 4, "registryID": 5]], &sender, &description
    )

    XCTAssertEqual(
      failure,
      "the simulator has no usable keyboard HID service: 0 keyboard services, 0 with a matching display, 0 with a readable registry ID"
    )
    XCTAssertEqual(sender, 0)
  }
}
#endif
