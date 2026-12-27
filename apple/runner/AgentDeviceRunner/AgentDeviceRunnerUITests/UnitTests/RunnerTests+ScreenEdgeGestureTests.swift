import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS) && targetEnvironment(simulator)
private let cancelBit: UInt32 = 1 << 7

extension RunnerTests {
  func testTapContactIsAPlainDownAndLift() {
    var failure: NSString?
    var touchDown: ObjCBool = false
    let events = RunnerTapContactDispatches(-1, &failure, &touchDown)
    // A plain finger: range, touch and position only, never an edge-swipe or cancel bit.
    let plainFingerBits: UInt32 = (1 << 0) | (1 << 1) | (1 << 2)

    XCTAssertNil(failure)
    XCTAssertTrue(touchDown.boolValue)
    XCTAssertEqual(events.map { $0["touching"]?.boolValue }, [true, false], "touch-down, then touch-up")
    XCTAssertFalse(events.contains { ($0["mask"]?.uint32Value ?? 0) & ~plainFingerBits != 0 })
  }

  func testTapContactSendsNothingWithoutItsTerminalEventAndCancelsAFailedLift() {
    for failingFrame in [0, 1] {
      var failure: NSString?
      var touchDown: ObjCBool = true
      let events = RunnerTapContactDispatches(failingFrame, &failure, &touchDown)
      XCTAssertNotNil(failure, "frame \(failingFrame)")
      XCTAssertTrue(events.isEmpty, "frame \(failingFrame): nothing goes down without its terminal event")
      XCTAssertFalse(touchDown.boolValue, "frame \(failingFrame)")
    }
    var failure: NSString?
    var touchDown: ObjCBool = false
    let events = RunnerTapContactDispatches(2, &failure, &touchDown)
    XCTAssertNotNil(failure)
    XCTAssertTrue(touchDown.boolValue, "the contact went down before the lift failed")
    XCTAssertEqual(events.map { $0["touching"]?.boolValue }, [true, false], "touch-down, then the cancel")
    XCTAssertNotEqual((events.last?["mask"]?.uint32Value ?? 0) & cancelBit, 0)
    XCTAssertEqual(events.last?["restamped"]?.boolValue, true, "stamped at dispatch")
  }

  func testSeriesTapGoesDownNoSoonerThanTheGapAfterThePreviousLift() {
    // A touch-down a few milliseconds after the previous lift reaches the app with that lift and is
    // dropped, so a press series leaves the gap between its taps.
    let gap = RunnerBackToBackTapContactGapMs(true)
    XCTAssertGreaterThanOrEqual(gap, 50)
  }

  func testIndependentTapGoesDownWithoutWaitingForThePreviousTap() {
    let gap = RunnerBackToBackTapContactGapMs(false)
    XCTAssertGreaterThanOrEqual(gap, 0)
    XCTAssertLessThan(gap, 50, "an independent tap does not wait for the series gap")
  }

  func testSeriesTapThatWouldGoDownPastItsDeadlineSendsNothing() {
    var missedDeadline: ObjCBool = false
    var touchDown: ObjCBool = true
    let missed = RunnerSeriesTapContactDispatchesBeforeDeadline(10, &missedDeadline, &touchDown)
    XCTAssertTrue(missedDeadline.boolValue, "the gap ends after the deadline")
    XCTAssertFalse(touchDown.boolValue)
    XCTAssertTrue(missed.isEmpty)

    let landed = RunnerSeriesTapContactDispatchesBeforeDeadline(500, &missedDeadline, &touchDown)
    XCTAssertFalse(missedDeadline.boolValue)
    XCTAssertTrue(touchDown.boolValue)
    XCTAssertEqual(landed.map { $0["touching"]?.boolValue }, [true, false])
  }

  func testEdgeContactLiftsWithoutUsingTheReservedCancel() {
    var failure: NSString?
    var touchDown: ObjCBool = false
    let events = RunnerEdgeContactDispatches(-1, &failure, &touchDown)

    XCTAssertNil(failure)
    XCTAssertTrue(touchDown.boolValue)
    XCTAssertEqual(events.count, 5, "touch-down, three moves, touch-up")
    XCTAssertEqual(events.map { $0["touching"]?.boolValue }, [true, true, true, true, false])
    XCTAssertFalse(events.contains { ($0["mask"]?.uint32Value ?? 0) & cancelBit != 0 })
  }

  func testEdgeContactDispatchesNothingWhenItCannotReserveItsEnd() {
    for failingFrame in [0, 1] {
      var failure: NSString?
      var touchDown: ObjCBool = true
      let events = RunnerEdgeContactDispatches(failingFrame, &failure, &touchDown)

      XCTAssertNotNil(failure, "frame \(failingFrame)")
      XCTAssertTrue(events.isEmpty, "frame \(failingFrame): nothing goes down without its terminal event")
      XCTAssertFalse(touchDown.boolValue, "frame \(failingFrame): the caller learns nothing was touched")
    }
  }

  func testEdgeContactCancelsWhenAMoveOrTheLiftCannotBeBuilt() {
    for (failingFrame, movesBeforeCancel) in [(2, 0), (3, 1), (5, 3)] {
      var failure: NSString?
      var touchDown: ObjCBool = false
      let events = RunnerEdgeContactDispatches(failingFrame, &failure, &touchDown)
      let terminal = events.last
      XCTAssertTrue(touchDown.boolValue, "frame \(failingFrame): the contact went down before it failed")

      XCTAssertNotNil(failure, "frame \(failingFrame)")
      XCTAssertEqual(events.count, 2 + movesBeforeCancel, "frame \(failingFrame): down, moves, cancel")
      XCTAssertEqual(
        events.dropLast().map { $0["touching"]?.boolValue },
        Array(repeating: true, count: 1 + movesBeforeCancel),
        "frame \(failingFrame): touch-down and every move before the cancel touched"
      )
      XCTAssertEqual(terminal?["touching"]?.boolValue, false, "frame \(failingFrame)")
      XCTAssertNotEqual((terminal?["mask"]?.uint32Value ?? 0) & cancelBit, 0, "frame \(failingFrame)")
      XCTAssertEqual(terminal?["restamped"]?.boolValue, true, "frame \(failingFrame): stamped at dispatch")
    }
  }

  func testTouchscreenWithoutATransportIsTheDisplaysOnlyCandidate() {
    // Reported on iOS 18.1 and 26.5 simulators: the touchscreen service reads no Transport.
    let selection = touchscreenSelection([touchscreen(registryID: 7, transport: nil)])

    XCTAssertNil(selection.failure)
    XCTAssertEqual(selection.sender, 7)
    XCTAssertEqual(
      selection.description,
      "registryID=7 Transport=<missing> Product=<missing> Built-In=<missing> displayUUID=D1"
    )
  }

  func testCoreDeviceTouchscreenWinsOverAServiceWithoutTransport() {
    let selection = touchscreenSelection([
      touchscreen(registryID: 3, transport: nil),
      touchscreen(registryID: 9, transport: "CoreDevice"),
    ])

    XCTAssertNil(selection.failure)
    XCTAssertEqual(selection.sender, 9)
  }

  func testOldestCoreDeviceTouchscreenWinsWhenAWindowAddsAnother() {
    let selection = touchscreenSelection([
      touchscreen(registryID: 20, transport: "CoreDevice"),
      touchscreen(registryID: 10, transport: "CoreDevice"),
    ])

    XCTAssertNil(selection.failure)
    XCTAssertEqual(selection.sender, 10)
  }

  func testSeveralTouchscreensWithoutATransportAreAmbiguous() {
    let selection = touchscreenSelection([
      touchscreen(registryID: 3, transport: nil),
      touchscreen(registryID: 4, transport: nil),
    ])

    XCTAssertEqual(selection.sender, 0)
    XCTAssertEqual(
      selection.failure,
      "display 1 has 2 touchscreen HID services without a Transport, so none can be chosen"
    )
  }

  func testAnUnrecognizedTransportIsNeverChosenWithoutACoreDeviceTouchscreen() {
    let otherType = touchscreenSelection([touchscreen(registryID: 4, transport: 42 as NSNumber)])
    let otherValue = touchscreenSelection([touchscreen(registryID: 4, transport: "USB")])
    let besideAMissingOne = touchscreenSelection([
      touchscreen(registryID: 3, transport: nil),
      touchscreen(registryID: 4, transport: "USB"),
    ])

    for (selection, counts) in [
      (otherType, "other type: 1, other value: 0"),
      (otherValue, "other type: 0, other value: 1"),
      (besideAMissingOne, "other type: 0, other value: 1"),
    ] {
      XCTAssertEqual(selection.sender, 0, counts)
      XCTAssertTrue(
        selection.failure?.contains("unrecognized Transport (\(counts))") == true,
        selection.failure ?? "nil"
      )
    }
  }

  func testCoreDeviceTouchscreenWinsBesideAnUnrecognizedTransport() {
    let selection = touchscreenSelection([
      touchscreen(registryID: 4, transport: "USB"),
      touchscreen(registryID: 9, transport: "CoreDevice"),
    ])

    XCTAssertNil(selection.failure)
    XCTAssertEqual(selection.sender, 9)
    XCTAssertTrue(selection.description?.hasPrefix("registryID=9 Transport=CoreDevice") == true)
  }

  func testNoCandidateNamesTheConditionThatRejectedTheTouchscreens() {
    let otherDisplay = touchscreenSelection([touchscreen(registryID: 5, transport: "CoreDevice", displayUUID: "D2")])
    let unreadableID = touchscreenSelection([touchscreen(registryID: "5" as NSString, transport: "CoreDevice")])

    XCTAssertTrue(otherDisplay.failure?.contains("1 touchscreen service, 0 with a matching display") == true, otherDisplay.failure ?? "nil")
    XCTAssertTrue(unreadableID.failure?.contains("1 with a matching display, 0 with a readable registry ID") == true, unreadableID.failure ?? "nil")
  }

  private func touchscreen(registryID: Any, transport: Any?, displayUUID: String = "D1") -> [String: Any] {
    var service: [String: Any] = [
      "PrimaryUsagePage": 13,
      "PrimaryUsage": 4,
      "displayUUID": displayUUID,
      "registryID": registryID,
    ]
    if let transport { service["Transport"] = transport }
    return service
  }

  private func touchscreenSelection(
    _ services: [[String: Any]]
  ) -> (failure: String?, sender: UInt64, description: String?) {
    var sender: UInt64 = 0
    var description: NSString?
    let failure = RunnerTouchscreenSelection(services, "D1", &sender, &description)
    return (failure, sender, description as String?)
  }
}
#endif
