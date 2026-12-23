import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS) && targetEnvironment(simulator)
/// Stands in for a prepared `RunnerSimulatorTouch`. It answers the runner's tap message, never misses
/// a deadline, and hands the contact to `tap(at:touchDown:)`, which each double overrides. A double
/// that measures the box the runner normalized against overrides `contact(at:screenSize:touchDown:)`.
class RunnerSimulatorTouchDouble: NSObject {
  @objc(dispatchTapAtPoint:screenSize:continuesSeries:deadline:missedDeadline:touchDown:)
  final func dispatchTap(
    at point: CGPoint,
    screenSize: CGSize,
    continuesSeries: Bool,
    deadline: Date?,
    missedDeadline: UnsafeMutablePointer<ObjCBool>,
    touchDown: UnsafeMutablePointer<ObjCBool>
  ) -> NSString? {
    missedDeadline.pointee = false
    return contact(at: point, screenSize: screenSize, touchDown: touchDown)
  }

  /// The contact with the screen the runner normalized its point against. The default drops the box
  /// and keeps the contact seam most doubles care about.
  func contact(
    at point: CGPoint, screenSize: CGSize, touchDown: UnsafeMutablePointer<ObjCBool>
  ) -> NSString? {
    tap(at: point, touchDown: touchDown)
  }

  /// The contact itself: sets `touchDown` and returns nil on success or the failure.
  func tap(at point: CGPoint, touchDown: UnsafeMutablePointer<ObjCBool>) -> NSString? {
    touchDown.pointee = true
    return nil
  }
}

/// Stands in for a prepared `RunnerSimulatorTouch` whose tap contact goes down and then fails. It
/// counts the edge swipes sent through it.
final class InterruptedTapSimulatorTouch: RunnerSimulatorTouchDouble {
  var swipes = 0

  override func tap(at point: CGPoint, touchDown: UnsafeMutablePointer<ObjCBool>) -> NSString? {
    touchDown.pointee = true
    return "contact interrupted by the test"
  }

  @objc(dispatchSamples:screenSize:touchDown:)
  func dispatch(samples: NSArray, screenSize: CGSize, touchDown: UnsafeMutablePointer<ObjCBool>) -> NSString? {
    swipes += 1
    touchDown.pointee = true
    return nil
  }
}
#endif
