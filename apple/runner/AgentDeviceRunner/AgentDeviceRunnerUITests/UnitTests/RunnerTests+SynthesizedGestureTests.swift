import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS)
import ObjectiveC.runtime

private final class TapScreenFixture: NSObject {
  @objc let displayID: UInt = 1
}

private final class TapWindowFixture: NSObject {
  let prepare: () -> Void
  @objc let screen = TapScreenFixture()
  init(prepare: @escaping () -> Void) { self.prepare = prepare }
  @objc var frame: CGRect {
    prepare()
    return CGRect(x: 0, y: 0, width: 100, height: 100)
  }
}

private final class TapApplicationFixture: NSObject {
  @objc let processID: Int = 1
  @objc let interfaceOrientation: Int = 1
}

private final class TapRecordSpy: NSObject {
  static var syntheses = 0
  static var recordOrientations: [Int] = []
  static var recordReadError: String?
  /// Set, the record fails after XCTest was handed it, as a rejected synthesis does.
  static var failure: NSError?
  @objc(synthesizeWithError:)
  func synthesize(error: AutoreleasingUnsafeMutablePointer<NSError?>?) -> Bool {
    Self.syntheses += 1
    if let failure = Self.failure {
      error?.pointee = failure
      return false
    }
    Self.recordReadError = RunnerObjCExceptionCatcher.catchException {
      if let orientation = self.value(forKey: "interfaceOrientation") as? NSNumber {
        Self.recordOrientations.append(orientation.intValue)
      }
    }
    return true
  }
}

extension RunnerTests {
  func testTapDeadlineExpiringDuringEventPreparationDoesNotSynthesize() throws {
    try withTapRecordSpy {
      let deadline = Date().addingTimeInterval(1)
      var prepared = false
      var preparationBeganBeforeDeadline = false
      let window = TapWindowFixture {
        preparationBeganBeforeDeadline = Date() < deadline
        while Date() < deadline { Thread.sleep(forTimeInterval: 0.001) }
        prepared = true
      }
      var dispatched: ObjCBool = true
      var message: NSString?
      let expired = RunnerSynthesizedGesture.synthesizeTap(
        withApplication: TapApplicationFixture(),
        resolvedWindow: window,
        interfaceOrientation: 1,
        point: CGPoint(x: 50, y: 50),
        deadline: deadline,
        dispatched: &dispatched,
        errorMessage: &message
      )

      XCTAssertTrue(preparationBeganBeforeDeadline)
      XCTAssertTrue(prepared)
      XCTAssertEqual(expired, .deadlineExceeded)
      XCTAssertFalse(dispatched.boolValue, "an expired deadline hands XCTest nothing")
      XCTAssertNil(message)
      XCTAssertEqual(TapRecordSpy.syntheses, 0)

      let control = RunnerSynthesizedGesture.synthesizeTap(
        withApplication: TapApplicationFixture(),
        resolvedWindow: TapWindowFixture {},
        interfaceOrientation: 1,
        point: CGPoint(x: 50, y: 50),
        deadline: .distantFuture,
        dispatched: &dispatched,
        errorMessage: &message
      )
      XCTAssertEqual(control, .succeeded, message as String? ?? "")
      XCTAssertTrue(dispatched.boolValue)
      XCTAssertEqual(TapRecordSpy.syntheses, 1)
    }
  }

  func testSynthesizedRecordKeepsTheConvertedPointsOrientation() throws {
    try withTapRecordSpy {
      var message: NSString?
      let result = RunnerSynthesizedGesture.synthesizeTap(
        withApplication: TapApplicationFixture(),
        resolvedWindow: TapWindowFixture {},
        interfaceOrientation: 4,
        point: CGPoint(x: 50, y: 50),
        deadline: .distantFuture,
        dispatched: nil,
        errorMessage: &message
      )
      XCTAssertEqual(result, .succeeded, message as String? ?? "")
      XCTAssertNil(TapRecordSpy.recordReadError)
      XCTAssertEqual(TapRecordSpy.recordOrientations, [4])
    }
  }

  /// A record that fails after XCTest was handed it may have run, so the tap reports it dispatched:
  /// the caller answers an unknown outcome and sends no second gesture, such as `back`'s edge swipe.
  func testTapRecordThatFailsAfterHandOffReportsItDispatched() throws {
    try withTapRecordSpy {
      TapRecordSpy.failure = NSError(domain: "RunnerTests", code: 1)
      var dispatched: ObjCBool = false
      var message: NSString?
      let failed = RunnerSynthesizedGesture.synthesizeTap(
        withApplication: TapApplicationFixture(),
        resolvedWindow: TapWindowFixture {},
        interfaceOrientation: 1,
        point: CGPoint(x: 50, y: 50),
        deadline: .distantFuture,
        dispatched: &dispatched,
        errorMessage: &message
      )
      XCTAssertEqual(failed, .failed)
      XCTAssertTrue(dispatched.boolValue)
      XCTAssertNotNil(message)
      XCTAssertEqual(TapRecordSpy.syntheses, 1)
    }
  }

  private func withTapRecordSpy(_ body: () throws -> Void) throws {
    let recordClass = try XCTUnwrap(NSClassFromString("XCSynthesizedEventRecord"))
    let selector = NSSelectorFromString("synthesizeWithError:")
    let method = try XCTUnwrap(class_getInstanceMethod(recordClass, selector))
    let spy = try XCTUnwrap(class_getInstanceMethod(TapRecordSpy.self, selector))
    let original = method_getImplementation(method)
    method_setImplementation(method, method_getImplementation(spy))
    defer {
      method_setImplementation(method, original)
      TapRecordSpy.failure = nil
    }
    TapRecordSpy.syntheses = 0
    TapRecordSpy.failure = nil
    TapRecordSpy.recordOrientations = []
    TapRecordSpy.recordReadError = nil
    try body()
  }

}
#endif
