import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS) && targetEnvironment(simulator)
extension RunnerTests {
  func testUnavailableKeyboardFallsBackToTheXCTestClearRoute() {
    let keys = Self.simulatorClearKeys(endsEntry: false) { _ in nil }
    var events: [String] = []
    XCTAssertNil(keys.send(selectAll: { events.append("select") }, delete: { events.append("delete") }))
    XCTAssertEqual(events, ["select", "delete"])
  }

  func testFieldEditsNeedABoundFieldAndAKeyboard() {
    XCTAssertNil(Self.simulatorFieldEdits(prepare: { _ in XCTFail("no field to edit"); return nil }, bind: { nil }))
    var prepared = 0
    let edits = Self.simulatorFieldEdits(prepare: { _ in prepared += 1; return nil }, bind: { RunnerSimulatorField() })
    XCTAssertNil(edits)
    XCTAssertEqual(prepared, 1)
  }

  /// Before iOS 27 a HID Delete that ends the entry leaves the software keyboard hidden.
  func testAClearThatEndsTheEntryDeletesThroughXCTestBeforeIOS27() {
    var prepared = 0
    let keys = Self.simulatorClearKeys(endsEntry: true) { _ in
      prepared += 1
      return nil
    }
    XCTAssertEqual(keys.name, "xctest")
    if #available(iOS 27.0, *) {
      XCTAssertEqual(prepared, 1, "iOS 27 hides the keyboard for every XCTest key record")
    } else {
      XCTAssertEqual(prepared, 0)
    }
  }

  func testFailedHIDDeleteNeverRepeatsTheKeyThroughXCTest() {
    let keys = ClearKeys.simulatorHIDDelete { "dispatch failed" }
    let failure = keys.send(selectAll: {}) { XCTFail("HID may already have sent key-down") }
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
