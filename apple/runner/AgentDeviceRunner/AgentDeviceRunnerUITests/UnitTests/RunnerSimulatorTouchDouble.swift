import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS && os(iOS) && targetEnvironment(simulator)
/// Stands in for a prepared `RunnerSimulatorTouch`. It answers the runner's tap message, never misses
/// a deadline, and hands the contact to `tap(at:touchDown:)`, which each double overrides.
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
    return tap(at: point, touchDown: touchDown)
  }

  /// The contact itself: sets `touchDown` and returns nil on success or the failure.
  func tap(at point: CGPoint, touchDown: UnsafeMutablePointer<ObjCBool>) -> NSString? {
    touchDown.pointee = true
    return nil
  }
}
#endif
