import AgentDeviceSnapshotPresentation
import XCTest

/// A focused input that the captured tree leaves out, and the captured container it belongs to.
struct HiddenFocusedInput {
  let container: XCUIElementSnapshot
  let input: XCUIElementSnapshot
}

extension RunnerTests.SnapshotTraversalContext {
  /// The children of a captured node, with the hidden focused input under its container.
  func children(of snapshot: XCUIElementSnapshot) -> [XCUIElementSnapshot] {
    guard let hidden = hiddenFocusedInput, hidden.container === snapshot else { return snapshot.children }
    return snapshot.children + [hidden.input]
  }
}

extension RunnerTests {
  /// What one capture may spend on recovery. A capture spends nothing unless a keyboard is present
  /// (visible or off-screen) and no captured node holds focus.
  static let hiddenFocusedInputBudget: TimeInterval = 0.5
  /// Below this, the capture has no time for the recovery.
  static let hiddenFocusedInputMinimumBudget: TimeInterval = 0.1

  private struct HiddenFocusedInputTimeout: Error {}

  /// An accessible container, such as a React Native `Pressable` around a `TextInput`, hides the input
  /// from the tree. A hit test still reaches the input. Nil unless its focus and its container are both proven.
  func captureHiddenFocusedInput(
    app: XCUIApplication,
    rootSnapshot: XCUIElementSnapshot,
    viewport: SnapshotViewport,
    keyboardBand: RunnerKeyboardBandFact?,
    deadline: Date
  ) -> HiddenFocusedInput? {
#if os(iOS)
    guard keyboardBand?.allowsFocusedInputRecovery == true, case .reported(_, let interfaceOrientation) = viewport else { return nil }
    let slice = min(Self.hiddenFocusedInputBudget, deadline.timeIntervalSinceNow)
    guard slice >= Self.hiddenFocusedInputMinimumBudget else { return nil }
    let startedAt = Date()
    let hidden = try? runMainThreadWork(
      "hidden_focused_input",
      timeout: slice,
      timeoutError: { HiddenFocusedInputTimeout() }
    ) { () -> HiddenFocusedInput? in
      guard Self.firstSnapshot(in: rootSnapshot, where: self.snapshotHasKeyboardFocus) == nil else { return nil }
      // The reads stop before the slice ends, so the slice does not abandon main-thread work.
      let recoveryDeadline = startedAt.addingTimeInterval(slice * 0.8)
      // Only a full-screen app has container frames in the space that the hit test takes.
      let fullScreenFrame = Self.fullScreenFrame(of: app) { self.commandSoleScreenSize() }
      guard SnapshotGeometry.isPositiveFinite(fullScreenFrame) else { return nil }
      guard
        let responder = RunnerAXSnapshotBridge.responderElement(of: app, before: recoveryDeadline) as? NSObject,
        let container = Self.firstSnapshot(in: rootSnapshot, where: {
          responder.isEqual(RunnerAXSnapshotBridge.accessibilityElement(of: $0))
        })
      else { return nil }
      let screen = Self.screenGeometry(
        portraitSize: fullScreenFrame.size,
        interfaceOrientation: interfaceOrientation
      )
      let points = Self.hiddenInputProbePoints(in: container.frame).map {
        screen.digitizerPoint(from: SurfacePoint($0))
      }
      // Focus can move between the reads, so the returned input must still hold it, and an input that
      // the tree holds is not added again.
      guard
        let input = RunnerAXSnapshotBridge.focusedInput(in: responder, at: points, before: recoveryDeadline),
        self.snapshotHasKeyboardFocus(input),
        let element = RunnerAXSnapshotBridge.accessibilityElement(of: input) as? NSObject,
        Self.firstSnapshot(in: rootSnapshot, where: {
          element.isEqual(RunnerAXSnapshotBridge.accessibilityElement(of: $0))
        }) == nil
      else { return nil }
      return HiddenFocusedInput(container: container, input: input)
    }
    NSLog(
      "AGENT_DEVICE_RUNNER_HIDDEN_FOCUSED_INPUT found=%d elapsedMs=%d",
      hidden == nil ? 0 : 1,
      Int(Date().timeIntervalSince(startedAt) * 1000)
    )
    return hidden
#else
    return nil
#endif
  }

  /// At most 24 points: 8 columns separate inputs that share a row, and 3 rows find an input above or
  /// below its label. The middle row comes first, because one input usually fills it.
  static func hiddenInputProbePoints(in frame: CGRect) -> [CGPoint] {
    guard SnapshotGeometry.isPositiveFinite(frame) else { return [] }
    return [0.5, 0.25, 0.75].flatMap { row in
      (0..<8).map { column in
        CGPoint(
          x: frame.minX + frame.width * (CGFloat(column) + 0.5) / 8,
          y: frame.minY + frame.height * row
        )
      }
    }
  }

  private static func firstSnapshot(
    in root: XCUIElementSnapshot,
    where matches: (XCUIElementSnapshot) -> Bool
  ) -> XCUIElementSnapshot? {
    var pending = [root]
    while let snapshot = pending.popLast() {
      if matches(snapshot) { return snapshot }
      pending.append(contentsOf: snapshot.children)
    }
    return nil
  }
}
