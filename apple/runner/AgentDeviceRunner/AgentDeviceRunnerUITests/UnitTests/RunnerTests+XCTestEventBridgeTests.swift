import XCTest

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
final class DisplayScreenFixture: NSObject {
  @objc let displayID: UInt
  init(_ displayID: UInt) { self.displayID = displayID }
}

/// A window the runtime answers only once its query has resolved. `frame` is the read that
/// resolves it: while the query is unresolved `screen` names main, which is what a fresh runner
/// process that has not queried this app yet reports (#2728).
final class DisplayWindowFixture: NSObject {
  private let windowFrame: CGRect
  private let resolvedDisplayID: UInt
  private let present: Bool
  private(set) var resolved = false
  private lazy var windowScreen = DisplayScreenFixture(resolvedDisplayID)
  init(frame: CGRect, displayID: UInt, present: Bool = true) {
    self.windowFrame = frame
    self.resolvedDisplayID = displayID
    self.present = present
  }
  @objc var exists: Bool { present }
  @objc var frame: CGRect {
    resolved = true
    return windowFrame
  }
  // Handed back as one object so a test can prove the resolver captures the screen the window
  // reported rather than a fresh value for the same key. Unresolved, it names main.
  @objc var screen: NSObject { resolved ? windowScreen : DisplayScreenFixture(1) }

  override func value(forKey key: String) -> Any? {
    switch key {
    case "exists": return exists
    case "frame":
#if os(macOS)
      return NSValue(rect: frame)
#else
      return NSValue(cgRect: frame)
#endif
    case "screen": return screen
    default: return super.value(forKey: key)
    }
  }
}

private final class DisplayWindowsFixture: NSObject {
  @objc let firstMatch: NSObject
  init(_ window: NSObject) { firstMatch = window }
}

private final class WindowListFixture: NSObject {
  @objc let allElementsBoundByIndex: [NSObject]
  init(_ windows: [NSObject]) { allElementsBoundByIndex = windows }
}

private final class DisplayApplicationFixture: NSObject {
  @objc let windows: NSObject
  convenience init(_ window: NSObject) {
    self.init(windows: DisplayWindowsFixture(window))
  }
  init(windows: NSObject) { self.windows = windows }
}

/// A `windows` query the runtime refuses to answer. KVC raises on a key an object does not expose
/// rather than returning nil, which is exactly how a private XCTest read fails when it renames.
private final class UnanswerableWindowsFixture: NSObject {}

/// A window whose frame resolves but whose screen key the runtime would not answer.
private final class ScreenlessWindowFixture: NSObject {
  @objc let exists: Bool = true
  @objc var frame: CGRect { CGRect(x: 0, y: 0, width: 951, height: 669) }
}

/// A window whose frame key the runtime would not answer. The gesture path holds this object across
/// a command boundary, so a frame read that raises must fail closed inside the resolver.
private final class FramelessWindowFixture: NSObject {
  @objc let exists: Bool = true
}

/// Minimal `CADisplay` stand-in exposing the three selectors `RunnerSelectSoleInteractiveScreen`
/// inspects (`displayId`, `displayType`, `isCloning`).
private final class DisplayInventoryFixture: NSObject {
  @objc let displayId: UInt32
  @objc let displayType: Int
  @objc let isCloning: Bool
  init(displayId: UInt32, displayType: Int, isCloning: Bool) {
    self.displayId = displayId
    self.displayType = displayType
    self.isCloning = isCloning
  }
}

/// `CADisplay` stand-in missing `isCloning` so missing private selectors fail closed.
private final class PartialDisplayInventoryFixture: NSObject {
  @objc let displayId: UInt32
  @objc let displayType: Int
  init(displayId: UInt32, displayType: Int) {
    self.displayId = displayId
    self.displayType = displayType
  }
}

/// Screen stand-in whose `displayID` KVC lookup raises instead of answering a number.
private final class UnreadableScreenFixture: NSObject {}

/// `CADisplay` stand-in whose `isCloning` getter raises an Objective-C exception.
private final class RaisingDisplayInventoryFixture: NSObject {
  @objc let displayId: UInt32
  @objc let displayType: Int
  init(displayId: UInt32, displayType: Int) {
    self.displayId = displayId
    self.displayType = displayType
  }
  @objc var isCloning: Bool {
    NSException(name: .genericException, reason: "simulated CADisplay failure", userInfo: nil).raise()
    return false
  }
}

extension RunnerTests {
  func testSynthesizedDisplayRoutesByTheResolvedWindow() {
    let window = DisplayWindowFixture(frame: CGRect(x: 0, y: 0, width: 951, height: 669), displayID: 3)
    var displayID: UInt = 0
    XCTAssertNil(RunnerResolveWindowDisplayID(window, &displayID))
    XCTAssertEqual(displayID, 3)
    XCTAssertTrue(window.resolved, "the window path must resolve the frame before reading its screen")
  }

  /// #5574: the simulator HID contact normalizes against the screen this resolver answers, so a
  /// routed tap measures the display it dispatches on even when the host attached another one.
  func testRoutedScreenResolverHandsBackTheScreenTheResolvedWindowReported() {
    let window = DisplayWindowFixture(frame: CGRect(x: 0, y: 0, width: 393, height: 852), displayID: 1)
    var screen: AnyObject?
    var displayID: UInt = 0
    XCTAssertNil(RunnerResolveWindowScreen(window, &screen, &displayID))
    XCTAssertEqual(displayID, 1)
    XCTAssertTrue(
      screen === window.screen,
      "the contact must normalize against the screen object this window reported, not a re-queried one"
    )
  }

  func testRoutedScreenResolverRefusesWithoutTouchingTheCallerScreen() {
    var screen: AnyObject? = NSObject()
    var displayID: UInt = 99
    XCTAssertNotNil(
      RunnerResolveWindowScreen(ScreenlessWindowFixture(), &screen, &displayID),
      "a window with no answerable screen must refuse"
    )
    XCTAssertNil(screen, "a refusal empties the screen, so no caller can dispatch on a stale one")
    XCTAssertEqual(displayID, 99)
  }

  /// The routed screen's own read, not the sole screen's: an attached display makes the sole-screen
  /// read answer nothing while the window's screen still reports its box.
  #if os(iOS) && targetEnvironment(simulator)
  func testRoutedScreenPortraitSizeOrdersSidesAndRefusesAnUnmeasurableScreen() {
    let portrait = RunnerScreenPortraitSize(SizedScreenFixture(widthPx: 1170, heightPx: 2532, scale: 3))
    XCTAssertEqual(portrait, CGSize(width: 390, height: 844))
    let turned = RunnerScreenPortraitSize(SizedScreenFixture(widthPx: 2532, heightPx: 1170, scale: 3))
    XCTAssertEqual(turned, CGSize(width: 390, height: 844), "a turned panel reports the portrait box")
    XCTAssertEqual(RunnerScreenPortraitSize(SizedScreenFixture(widthPx: 1170, heightPx: 2532, scale: 0)), .zero)
    // A finite positive scale can still divide to infinity, which is no box to normalize by.
    XCTAssertEqual(RunnerScreenPortraitSize(SizedScreenFixture(widthPx: 1170, heightPx: 2532, scale: 1e-320)), .zero)
    XCTAssertEqual(RunnerScreenPortraitSize(nil), .zero)
  }
  #endif

  func testSynthesizedDisplayPreservesPrimaryWindowIdentity() {
    let window = DisplayWindowFixture(frame: CGRect(x: 0, y: 0, width: 466, height: 678), displayID: 1)
    var displayID: UInt = 0
    XCTAssertNil(RunnerResolveWindowDisplayID(window, &displayID))
    XCTAssertEqual(displayID, 1)
  }

  func testSynthesizedDisplayRefusesWindowWithoutQualifyingFrame() {
    for frame in [CGRect.zero, .null, .infinite] {
      let window = DisplayWindowFixture(frame: frame, displayID: 3)
      var displayID: UInt = 99
      XCTAssertNotNil(RunnerResolveWindowDisplayID(window, &displayID))
      XCTAssertEqual(displayID, 99)
    }
  }

  func testSynthesizedDisplayRefusesWindowWithNoDisplayIDOrNoScreenAnswer() {
    let noDisplayWindow = DisplayWindowFixture(frame: CGRect(x: 0, y: 0, width: 951, height: 669), displayID: 0)
    let screenlessWindow = ScreenlessWindowFixture()
    for window in [noDisplayWindow, screenlessWindow] as [NSObject] {
      var displayID: UInt = 99
      let error = RunnerResolveWindowDisplayID(window, &displayID)
      XCTAssertNotNil(error)
      XCTAssertTrue(
        error?.contains("no resolved window display ID") ?? false,
        "expected the typed screen refusal, got \(error ?? "nil")"
      )
      XCTAssertEqual(displayID, 99)
    }
  }

  func testSynthesizedDisplayRefusesAWindowWhoseFrameLookupRaises() {
    var displayID: UInt = 99
    let reason = RunnerResolveWindowDisplayID(FramelessWindowFixture(), &displayID)
    XCTAssertNotNil(reason, "a frame read that raises must be caught, not handed to the gesture path")
    XCTAssertTrue(
      reason?.contains("no resolved application window") ?? false,
      "expected the typed window refusal, got \(reason ?? "nil")"
    )
    XCTAssertEqual(displayID, 99)
  }

  func testResolvedScreenHandsBackTheScreenTheResolvedWindowReported() {
    let window = DisplayWindowFixture(frame: CGRect(x: 0, y: 0, width: 951, height: 669), displayID: 3)
    var screen: AnyObject?
    var displayID: UInt = 0
    var failure = RunnerApplicationScreenFailure.unresolvedScreen
    XCTAssertTrue(
      RunnerResolveApplicationScreen(DisplayApplicationFixture(window), &screen, &displayID, &failure)
    )
    XCTAssertEqual(displayID, 3)
    XCTAssertTrue(window.resolved, "the window's screen only answers once its query resolved")
    XCTAssertTrue(
      screen === window.screen,
      "the capture must go to the screen object this window reported, not a re-queried one"
    )
  }

  /// Reads the screen a windowless route would capture, poisoned so each refusal proves it emptied
  /// every out-parameter. Returns what the resolver answered.
  private func resolveApplicationScreenThatRefuses(
    _ application: NSObject,
    file: StaticString = #filePath,
    line: UInt = #line
  ) -> (screen: AnyObject?, displayID: UInt, failure: RunnerApplicationScreenFailure) {
    var screen: AnyObject? = NSObject()
    var displayID: UInt = 99
    var failure = RunnerApplicationScreenFailure.none
    XCTAssertFalse(
      RunnerResolveApplicationScreen(application, &screen, &displayID, &failure),
      file: file,
      line: line
    )
    return (screen, displayID, failure)
  }

  func testResolvedScreenRefusesAWindowLookupThatRaises() {
    let read = resolveApplicationScreenThatRefuses(
      DisplayApplicationFixture(windows: UnanswerableWindowsFixture())
    )
    XCTAssertEqual(read.failure, .unresolvedWindow)
    XCTAssertNil(read.screen)
    XCTAssertEqual(read.displayID, 0)
  }

  func testResolvedScreenRefusesAResolvedWindowWithNoAnswerableScreen() {
    let read = resolveApplicationScreenThatRefuses(DisplayApplicationFixture(ScreenlessWindowFixture()))
    XCTAssertEqual(read.failure, .unresolvedScreen)
    XCTAssertNil(read.screen)
    XCTAssertEqual(read.displayID, 0)
  }

  func testResolvedScreenRefusesAWindowReportingNoDisplayID() {
    let window = DisplayWindowFixture(frame: CGRect(x: 0, y: 0, width: 466, height: 678), displayID: 0)
    let read = resolveApplicationScreenThatRefuses(DisplayApplicationFixture(window))
    XCTAssertEqual(read.failure, .unresolvedScreen)
    XCTAssertNil(read.screen)
    XCTAssertEqual(read.displayID, 0)
  }

  func testResolvedScreenRefusesAnEmptyWindowFrameWithoutNamingAnyDisplay() {
    let window = DisplayWindowFixture(frame: .zero, displayID: 3)
    let read = resolveApplicationScreenThatRefuses(DisplayApplicationFixture(window))
    XCTAssertEqual(read.failure, .unresolvedWindow)
    XCTAssertNil(read.screen, "a dark panel must never become the capture target by default")
  }

  /// A cold query answers `frame` with a usable rect on some runtimes while its `exists` says the
  /// window is not there. Geometry alone must not be trusted into capturing a panel nobody resolved.
  func testResolvedScreenRefusesAWindowTheQuerySaysIsNotThere() {
    let window = DisplayWindowFixture(
      frame: CGRect(x: 0, y: 0, width: 951, height: 669),
      displayID: 3,
      present: false
    )
    let read = resolveApplicationScreenThatRefuses(DisplayApplicationFixture(window))
    XCTAssertEqual(read.failure, .unresolvedWindow)
    XCTAssertNil(read.screen)
    XCTAssertEqual(read.displayID, 0)
    XCTAssertFalse(window.resolved, "a missing window's frame lookup records an XCTest failure")
  }
  /// The sole-screen rule's decision, at the seam the production probe feeds: the values the
  /// AXRuntime probe reads in, never a device list. The windowed/unknown rows below fail without
  /// the fills-screen proof, on any family and on the macOS host lane, and each keeps its exact
  /// typed outcome — `not fills-screen` alone cannot tell windowed from unknown.
  func testFullScreenEvidenceDecidesFromForegroundValues() {
    let screen = CGRect(x: 0, y: 0, width: 834, height: 1210)
    let cases: [(name: String, targetPid: pid_t, primaryPid: pid_t, window: CGRect, screen: CGRect, expected: RunnerFullScreenEvidence)] = [
      ("same frame", 100, 100, screen, screen, .fillsScreen),
      // Sub-pixel layout rounding is not a window; it stays inside the 0.5 tolerance.
      ("0.4-pt displacement", 100, 100, screen.offsetBy(dx: 0.4, dy: -0.4), screen, .fillsScreen),
      // A window that shows the app in part of the screen (Windowed Apps or Stage Manager).
      ("placed window", 100, 100, CGRect(x: 224, y: 128, width: 386, height: 954), screen, .windowed),
      // Each component alone, so no comparison can be dropped for an equal-size shortcut.
      ("1-pt minX past the tolerance", 100, 100, screen.offsetBy(dx: 1, dy: 0), screen, .windowed),
      ("1-pt minY past the tolerance", 100, 100, screen.offsetBy(dx: 0, dy: 1), screen, .windowed),
      ("1-pt narrower", 100, 100, screen.insetBy(dx: 0.5, dy: 0), screen, .windowed),
      ("1-pt shorter", 100, 100, screen.insetBy(dx: 0, dy: 0.5), screen, .windowed),
      // A window at the origin is still potentially windowed: the origin proves nothing alone.
      ("smaller window at (0,0)", 100, 100, CGRect(x: 0, y: 0, width: 834, height: 600), screen, .windowed),
      // A different app owns the foreground, so the screen is not this app's to fill.
      ("foreign primary pid", 100, 77, screen, screen, .notPrimaryApp),
      // An unreadable pid or frame proves nothing, and the answer is Unknown, never a guess.
      ("unreadable target pid", 0, 100, screen, screen, .unknown),
      ("unreadable primary pid", 100, 0, screen, screen, .unknown),
      ("null window", 100, 100, .null, screen, .unknown),
      ("empty window", 100, 100, .zero, screen, .unknown),
      ("null screen", 100, 100, screen, .null, .unknown),
      ("empty screen", 100, 100, screen, .zero, .unknown),
      // The infinite sentinel is the framework's own "no measurement" marker (CGRectInfinite's
      // components are finite extremes), so the predicate refuses it and the answer is Unknown.
      ("infinite window", 100, 100, .infinite, screen, .unknown),
      // A non-finite frame component is a runtime that said nothing, not a window that differs:
      // the answer is Unknown, never the Windowed a comparison of the numbers would read as.
      ("NaN window origin", 100, 100, CGRect(x: CGFloat.nan, y: 0, width: 834, height: 1210), screen, .unknown),
      ("infinite screen width", 100, 100, screen, CGRect(x: 0, y: 0, width: CGFloat.infinity, height: 1210), .unknown),
    ]
    for (name, targetPid, primaryPid, window, screenFrame, expected) in cases {
      XCTAssertEqual(
        RunnerFullScreenEvidenceFromForeground(targetPid, primaryPid, window, screenFrame),
        expected,
        name
      )
    }
  }
  /// The frame a private AX or snapshot root must equal to prove that the app fills the screen. On a
  /// physical device AXRuntime answers no app from the runner, so Unknown evidence falls to the sole
  /// XCTest screen; evidence that the app is windowed or not primary never does.
  func testFullScreenProofFrameFallsToTheSoleScreenOnlyForUnknownEvidence() {
    let probed = CGRect(x: 0, y: 0, width: 834, height: 1210)
    let portrait = CGSize(width: 440, height: 956)
    let soleScreen = CGRect(origin: .zero, size: portrait)
    let cases: [(name: String, evidence: RunnerFullScreenEvidence, soleScreen: CGSize, expected: CGRect)] = [
      ("fills screen keeps the probed screen", .fillsScreen, portrait, probed),
      ("windowed refuses", .windowed, portrait, .null),
      ("foreign primary app refuses", .notPrimaryApp, portrait, .null),
      ("unknown takes the sole screen", .unknown, portrait, soleScreen),
      // A failed sole-screen read (CGSizeZero) proves nothing.
      ("unknown with no sole screen refuses", .unknown, .zero, .null),
      // Width and height swapped: no read here says which way to rotate the root.
      ("unknown with a landscape sole screen refuses", .unknown, CGSize(width: 956, height: 440), .null),
      ("unknown with a non-finite sole screen refuses", .unknown, CGSize(width: CGFloat.nan, height: 956), .null),
    ]
    for (name, evidence, soleScreenSize, expected) in cases {
      let frame = RunnerFullScreenProofFrame(evidence, probed, soleScreenSize)
      if expected.isNull {
        XCTAssertTrue(frame.isNull, name)
      } else {
        XCTAssertEqual(frame, expected, name)
      }
    }
    // The sole screen admits only a root that is the whole screen at the origin, never a placed
    // window's local root (#4399).
    XCTAssertTrue(Self.isFullScreenAtOrigin(soleScreen, fullScreenFrame: soleScreen))
    XCTAssertFalse(
      Self.isFullScreenAtOrigin(CGRect(x: 0, y: 0, width: 440, height: 600), fullScreenFrame: soleScreen)
    )
  }
  // MARK: - The lit panel's window (ADR 0025)

  /// The inner panel as the host names it: 669x951 native points, presented turned as 951x669.
  private static let innerPanel = RunnerLitPanel(displayID: 3, widthPt: 669, heightPt: 951)
  private static let innerHome = CGRect(x: 0, y: 0, width: 951, height: 669)
  /// SpringBoard's first window: the status bar on the outer panel, whichever panel is lit.
  private static let outerStatusBar = CGRect(x: 452, y: 0, width: 226, height: 155.3)

  private func resolveLitPanelWindow(
    _ windows: [NSObject],
    panel: RunnerLitPanel = innerPanel
  ) -> (failure: RunnerApplicationScreenFailure, window: AnyObject?, frame: CGRect, screen: AnyObject?) {
    var window: AnyObject?
    var frame = CGRect.null
    var screen: AnyObject?
    let failure = RunnerResolveLitPanelWindow(
      DisplayApplicationFixture(windows: WindowListFixture(windows)), panel, &window, &frame, &screen)
    return (failure, window, frame, screen)
  }

  func testLitPanelWindowSkipsTheFirstWindowOnTheDarkPanel() {
    let statusBar = DisplayWindowFixture(frame: Self.outerStatusBar, displayID: 1)
    let home = DisplayWindowFixture(frame: Self.innerHome, displayID: 3)
    let later = DisplayWindowFixture(frame: Self.innerHome, displayID: 3)
    let walk = resolveLitPanelWindow([statusBar, home, later])
    XCTAssertEqual(walk.failure, .none)
    XCTAssertTrue(walk.window === home)
    XCTAssertEqual(walk.frame, Self.innerHome)
    XCTAssertFalse(later.resolved, "the walk stops at the first full-panel window")
  }

  func testLitPanelWindowAcceptsThePanelBoxEitherWayUp() {
    for frame in [CGRect(x: 0, y: 0, width: 669, height: 951), Self.innerHome] {
      let window = DisplayWindowFixture(frame: frame, displayID: 3)
      let walk = resolveLitPanelWindow([window])
      XCTAssertEqual(walk.failure, .none, "\(frame)")
      XCTAssertTrue(walk.window === window)
    }
  }

  /// A full-size window on the dark panel is the trap: geometry alone would book a screen nobody
  /// is looking at.
  func testLitPanelWindowRefusesWindowsThatAreAllOnTheDarkPanel() {
    let walk = resolveLitPanelWindow([
      DisplayWindowFixture(frame: Self.outerStatusBar, displayID: 1),
      DisplayWindowFixture(frame: CGRect(x: 0, y: 0, width: 466, height: 678), displayID: 1),
    ])
    XCTAssertEqual(walk.failure, .offLitPanel)
    XCTAssertNil(walk.window)
    XCTAssertEqual(resolveLitPanelWindow([]).failure, .unresolvedWindow, "no window at all")
  }

  /// An unread window list is not an app without windows: it must not reach the system-surface
  /// fallback, which only `UnresolvedWindow` takes.
  func testLitPanelWindowRefusesAWindowListItCannotRead() {
    var window: AnyObject?
    var frame = CGRect.null
    var screen: AnyObject?
    let failure = RunnerResolveLitPanelWindow(
      DisplayApplicationFixture(windows: UnanswerableWindowsFixture()), Self.innerPanel, &window, &frame, &screen)
    XCTAssertEqual(failure, .unresolvedScreen)
    XCTAssertNil(window)
  }

  /// A window the walk could not place may itself be the panel's surface, so a full-panel window
  /// read after it is not booked.
  func testLitPanelWindowRefusesAFullPanelWindowReadAfterAnUnplacedOne() {
    let home = DisplayWindowFixture(frame: Self.innerHome, displayID: 3)
    let walk = resolveLitPanelWindow([ScreenlessWindowFixture(), home])
    XCTAssertEqual(walk.failure, .unresolvedScreen)
    XCTAssertNil(walk.window)
  }

  func testLitPanelWindowRefusesAFrameReadExceptionBeforeAnyLaterWindow() {
    let laterWindows: [[NSObject]] = [
      [],
      [DisplayWindowFixture(frame: Self.innerHome, displayID: 3)],
      [DisplayWindowFixture(frame: Self.outerStatusBar, displayID: 1)],
    ]
    for later in laterWindows {
      let walk = resolveLitPanelWindow([FramelessWindowFixture()] + later)
      XCTAssertEqual(walk.failure, .unresolvedScreen)
      XCTAssertNil(walk.window)
      XCTAssertTrue(walk.frame.isNull)
    }
  }

  /// An app that occupies part of the lit panel has no full-panel box; being on the lit display is
  /// still the fact the first-window route could not establish.
  func testLitPanelWindowBooksTheLargestWindowOnTheLitDisplay() {
    let strip = DisplayWindowFixture(frame: Self.outerStatusBar, displayID: 3)
    let sheet = DisplayWindowFixture(frame: CGRect(x: 0, y: 90, width: 300, height: 400), displayID: 3)
    let walk = resolveLitPanelWindow([
      DisplayWindowFixture(frame: Self.innerHome, displayID: 1), strip, sheet,
    ])
    XCTAssertEqual(walk.failure, .none)
    XCTAssertTrue(walk.window === sheet)
  }

  /// A window the walk could not place, or one past its cap, could be the panel's surface, so a
  /// lesser window is not booked in its place.
  func testLitPanelWindowRefusesALesserWindowWhenTheListWasNotFullyPlaced() {
    let sheet = DisplayWindowFixture(frame: CGRect(x: 0, y: 90, width: 300, height: 400), displayID: 3)
    XCTAssertEqual(
      resolveLitPanelWindow([ScreenlessWindowFixture(), sheet]).failure, .unresolvedScreen)
    let beyondCap = (0..<Int(AGENT_DEVICE_MAX_LIT_PANEL_WINDOWS)).map { _ in
      DisplayWindowFixture(frame: Self.outerStatusBar, displayID: 1)
    } + [DisplayWindowFixture(frame: Self.innerHome, displayID: 3)]
    XCTAssertEqual(resolveLitPanelWindow([sheet] + beyondCap).failure, .unresolvedScreen)
  }

  /// #2995: a `frame` read on a window the query says is gone records an XCTest issue.
  func testLitPanelWindowNeverAsksAnAbsentWindowForItsFrame() {
    let absent = DisplayWindowFixture(frame: Self.innerHome, displayID: 3, present: false)
    let failure = resolveLitPanelWindow([absent]).failure
    XCTAssertEqual(failure, .unresolvedWindow)
    XCTAssertEqual(RunnerAppScreenCaptureFailure(failure).response.error?.code, "APP_SCREEN_WINDOW_UNRESOLVED")
    XCTAssertFalse(absent.resolved)
  }

  func testLitPanelElementSearchIncludesWindowsPastTheBookingCap() {
    let early = DisplayWindowFixture(frame: Self.innerHome, displayID: 3)
    let later = DisplayWindowFixture(frame: Self.innerHome, displayID: 3)
    let windows: [NSObject] = [early] + (0..<Int(AGENT_DEVICE_MAX_LIT_PANEL_WINDOWS)).map { _ in
      DisplayWindowFixture(frame: Self.outerStatusBar, displayID: 1)
    } + [later]
    let lit = RunnerCopyLitPanelWindows(
      DisplayApplicationFixture(windows: WindowListFixture(windows)), Self.innerPanel.displayID)
    XCTAssertEqual(lit?.count, 2)
    XCTAssertTrue((lit?.last as AnyObject) === later)
  }

  /// The one owner of the windows an element read may search: those that report the lit display.
  /// A window that is gone or names no display is left out.
  func testLitPanelWindowsAreTheWindowsThatReportTheLitDisplay() {
    let home = DisplayWindowFixture(frame: Self.innerHome, displayID: 3)
    let dock = DisplayWindowFixture(frame: Self.innerHome, displayID: 3)
    let windows: [NSObject] = [
      DisplayWindowFixture(frame: Self.outerStatusBar, displayID: 1), home, ScreenlessWindowFixture(),
      DisplayWindowFixture(frame: Self.innerHome, displayID: 3, present: false), dock,
    ]
    let lit = RunnerCopyLitPanelWindows(
      DisplayApplicationFixture(windows: WindowListFixture(windows)), Self.innerPanel.displayID)
    XCTAssertEqual(lit?.count, 2)
    XCTAssertTrue((lit?.first as AnyObject) === home)
    XCTAssertTrue((lit?.last as AnyObject) === dock)
    XCTAssertNil(
      RunnerCopyLitPanelWindows(
        DisplayApplicationFixture(windows: UnanswerableWindowsFixture()), Self.innerPanel.displayID),
      "an unreadable window list is not an empty lit display"
    )
  }

  func testLitPanelScreenIsTheScreenTheChosenWindowReported() {
    let home = DisplayWindowFixture(frame: Self.innerHome, displayID: 3)
    let walk = resolveLitPanelWindow([DisplayWindowFixture(frame: Self.outerStatusBar, displayID: 1), home])
    XCTAssertEqual(walk.failure, .none)
    XCTAssertTrue(walk.screen === home.screen)
  }

  /// Non-integrated displays actively cloning another display (USB screen capture, AirPlay
  /// mirroring) do not host independent windows, so the sole integrated screen still resolves
  /// regardless of array order.
  func testSoleInteractiveScreenIgnoresActiveNonIntegratedMirrorDisplays() {
    let builtIn = DisplayScreenFixture(1)
    let single = RunnerSelectSoleInteractiveScreen([builtIn], nil)
    XCTAssertTrue((single as AnyObject?) === builtIn, "a single screen resolves without consulting CADisplay")

    for mirrorType in [1, 2, 3] {
      let mirror = DisplayScreenFixture(2)
      let displays: [NSObject] = [
        DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
        DisplayInventoryFixture(displayId: 2, displayType: mirrorType, isCloning: true),
      ]
      XCTAssertTrue(
        (RunnerSelectSoleInteractiveScreen([builtIn, mirror], displays) as AnyObject?) === builtIn,
        "built-in first with mirror displayType=\(mirrorType)"
      )
      XCTAssertTrue(
        (RunnerSelectSoleInteractiveScreen([mirror, builtIn], displays) as AnyObject?) === builtIn,
        "reversed order with mirror displayType=\(mirrorType) must not depend on array order"
      )
    }

    let usbMirror = DisplayScreenFixture(2)
    let wirelessMirror = DisplayScreenFixture(3)
    let threeDisplays: [NSObject] = [
      DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
      DisplayInventoryFixture(displayId: 2, displayType: 1, isCloning: true),
      DisplayInventoryFixture(displayId: 3, displayType: 2, isCloning: true),
    ]
    XCTAssertTrue(
      (RunnerSelectSoleInteractiveScreen([usbMirror, builtIn, wirelessMirror], threeDisplays) as AnyObject?) === builtIn,
      "multiple active non-integrated mirrors still leave one integrated screen"
    )
  }

  /// Foldables (two integrated panels), extended external displays (`isCloning == false`), and
  /// incomplete or raising display inventory must all fail closed.
  func testSoleInteractiveScreenRefusesFoldablesExtendedDisplaysAndUnreadableInventory() {
    let builtIn = DisplayScreenFixture(1)
    let second = DisplayScreenFixture(2)
    let inner = DisplayScreenFixture(3)
    let usbMirror = DisplayScreenFixture(4)

    XCTAssertNil(RunnerSelectSoleInteractiveScreen([], nil), "empty screen list")

    let foldableDisplays: [NSObject] = [
      DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
      DisplayInventoryFixture(displayId: 3, displayType: 0, isCloning: false),
    ]
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen([builtIn, inner], foldableDisplays),
      "two integrated panels must refuse"
    )
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen(
        [builtIn, inner, usbMirror],
        foldableDisplays + [DisplayInventoryFixture(displayId: 4, displayType: 1, isCloning: true)]
      ),
      "two integrated panels plus a mirror must still refuse"
    )

    for externalType in [1, 2, 3] {
      let extendedDisplays: [NSObject] = [
        DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
        DisplayInventoryFixture(displayId: 2, displayType: externalType, isCloning: false),
      ]
      XCTAssertNil(
        RunnerSelectSoleInteractiveScreen([builtIn, second], extendedDisplays),
        "non-cloning external displayType=\(externalType) can host app windows and must refuse"
      )
    }

    let integratedCloningDisplays: [NSObject] = [
      DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
      DisplayInventoryFixture(displayId: 3, displayType: 0, isCloning: true),
    ]
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen([builtIn, inner], integratedCloningDisplays),
      "an integrated display is never dropped as a mirror"
    )

    let externalOnlyDisplays: [NSObject] = [
      DisplayInventoryFixture(displayId: 2, displayType: 1, isCloning: false),
      DisplayInventoryFixture(displayId: 3, displayType: 2, isCloning: true),
    ]
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen([second, inner], externalOnlyDisplays),
      "the surviving screen must be an integrated display"
    )

    let allMirrorDisplays: [NSObject] = [
      DisplayInventoryFixture(displayId: 2, displayType: 1, isCloning: true),
      DisplayInventoryFixture(displayId: 3, displayType: 2, isCloning: true),
    ]
    XCTAssertNil(RunnerSelectSoleInteractiveScreen([second, inner], allMirrorDisplays), "all mirrors")

    let singleMirrorDisplays: [NSObject] = [
      DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
      DisplayInventoryFixture(displayId: 2, displayType: 1, isCloning: true),
    ]
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen([builtIn, DisplayScreenFixture(1)], singleMirrorDisplays),
      "duplicate integrated screen entries must refuse"
    )
    XCTAssertNil(RunnerSelectSoleInteractiveScreen([builtIn, second], nil), "missing CADisplay list")
    XCTAssertNil(RunnerSelectSoleInteractiveScreen([builtIn, second], []), "empty CADisplay list")
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen(
        [builtIn, DisplayScreenFixture(99)],
        singleMirrorDisplays
      ),
      "unmapped displayID must fail closed"
    )
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen(
        [builtIn, second],
        singleMirrorDisplays + [DisplayInventoryFixture(displayId: 2, displayType: 1, isCloning: false)]
      ),
      "duplicate CADisplay entries for one displayID must fail closed"
    )
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen(
        [builtIn, second],
        [
          DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
          PartialDisplayInventoryFixture(displayId: 2, displayType: 1),
        ]
      ),
      "missing isCloning selector must fail closed"
    )
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen(
        [builtIn, DisplayScreenFixture(0)],
        singleMirrorDisplays
      ),
      "zero displayID must fail closed"
    )
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen(
        [builtIn, UnreadableScreenFixture()],
        singleMirrorDisplays
      ),
      "KVC exception reading displayID must fail closed"
    )
    XCTAssertNil(
      RunnerSelectSoleInteractiveScreen(
        [builtIn, second],
        [
          DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
          RaisingDisplayInventoryFixture(displayId: 2, displayType: 1),
        ]
      ),
      "CADisplay exception must fail closed"
    )
  }

  #if os(iOS)
  private final class MeasurableDisplayScreenFixture: NSObject {
    private let screenDisplayID: UInt
    private let screenBounds: CGRect
    private let screenScale: CGFloat
    init(displayID: UInt, widthPx: CGFloat, heightPx: CGFloat, scale: CGFloat) {
      self.screenDisplayID = displayID
      self.screenBounds = CGRect(x: 0, y: 0, width: widthPx, height: heightPx)
      self.screenScale = scale
    }
    override func value(forKey key: String) -> Any? {
      switch key {
      case "displayID": return NSNumber(value: screenDisplayID)
      case "bounds": return NSValue(cgRect: screenBounds)
      case "scale": return NSNumber(value: Double(screenScale))
      default: return super.value(forKey: key)
      }
    }
  }

  /// Exercises the live `XCUIScreen.screens` + `CADisplay.displays` seam through
  /// `RunnerHasSoleInteractiveScreen`, `RunnerSoleScreenMeasurement`, and `RunnerResolveSoleScreen`.
  @MainActor
  func testLiveSoleScreenMeasurementAndResolutionIgnoreMirrorDisplayAndRefuseExtendedDisplay() throws {
    let mainScreen = MeasurableDisplayScreenFixture(displayID: 1, widthPx: 1125, heightPx: 2436, scale: 3)
    let mirrorScreen = DisplayScreenFixture(2)

    let restoreScreens = try Self.replaceClassMethodArray(
      on: XCUIScreen.self,
      selector: NSSelectorFromString("screens"),
      returning: [mainScreen, mirrorScreen]
    )
    defer { restoreScreens() }

    let displayClass: AnyClass = try XCTUnwrap(NSClassFromString("CADisplay"))
    let mirrorDisplays: [NSObject] = [
      DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
      DisplayInventoryFixture(displayId: 2, displayType: 1, isCloning: true),
    ]
    let restoreMirrorDisplays = try Self.replaceClassMethodArray(
      on: displayClass,
      selector: NSSelectorFromString("displays"),
      returning: mirrorDisplays
    )
    do {
      defer { restoreMirrorDisplays() }
      XCTAssertTrue(RunnerHasSoleInteractiveScreen())
      let measured = RunnerSoleScreenMeasurement()
      XCTAssertEqual(measured.points, CGSize(width: 375, height: 812))
      XCTAssertEqual(measured.scale, 3)
      if UIDevice.current.userInterfaceIdiom == .phone {
        var resolvedScreen: AnyObject?
        var resolvedDisplayID: UInt = 0
        XCTAssertNil(RunnerResolveSoleScreen(springboard, &resolvedScreen, &resolvedDisplayID))
        XCTAssertTrue(resolvedScreen === mainScreen)
        XCTAssertEqual(resolvedDisplayID, 1)
      }
    }

    let extendedDisplays: [NSObject] = [
      DisplayInventoryFixture(displayId: 1, displayType: 0, isCloning: false),
      DisplayInventoryFixture(displayId: 2, displayType: 1, isCloning: false),
    ]
    let restoreExtendedDisplays = try Self.replaceClassMethodArray(
      on: displayClass,
      selector: NSSelectorFromString("displays"),
      returning: extendedDisplays
    )
    defer { restoreExtendedDisplays() }
    XCTAssertFalse(RunnerHasSoleInteractiveScreen())
    let unresolved = RunnerSoleScreenMeasurement()
    XCTAssertEqual(unresolved.points, .zero)
    var refusedScreen: AnyObject? = NSObject()
    var refusedDisplayID: UInt = 99
    XCTAssertNotNil(RunnerResolveSoleScreen(springboard, &refusedScreen, &refusedDisplayID))
    XCTAssertNil(refusedScreen)
    XCTAssertEqual(refusedDisplayID, 99)
  }

  private static func replaceClassMethodArray(
    on targetClass: AnyClass,
    selector: Selector,
    returning values: [NSObject]
  ) throws -> () -> Void {
    let target = try XCTUnwrap(class_getClassMethod(targetClass, selector))
    let original = method_getImplementation(target)
    let block: @convention(block) (AnyObject) -> NSArray = { _ in values as NSArray }
    let replacement = imp_implementationWithBlock(block)
    method_setImplementation(target, replacement)
    return {
      method_setImplementation(target, original)
      imp_removeBlock(replacement)
    }
  }
  #endif
}
#endif
