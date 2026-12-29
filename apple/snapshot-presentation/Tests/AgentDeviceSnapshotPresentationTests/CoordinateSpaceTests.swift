import RecordingSupport
import AgentDeviceSnapshotPresentation
import CoreGraphics
import Foundation
import XCTest

/// The rotation table and the space a captured window declares (#2612). Pure geometry: it runs here,
/// without a simulator, and the runner's walkers are tested separately for threading it through.
final class CoordinateSpaceTests: XCTestCase {
  private struct WindowCoordinateSpaceFixture: Decodable {
    typealias Frame = FixtureRect

    struct Constants: Decodable {
      let quarterTurnTolerance: Double
    }

    struct QuarterTurnCase: Decodable {
      let name: String
      let window: Frame
      let app: Frame
      let quarterTurned: Bool
    }

    struct RotationCase: Decodable {
      let name: String
      let interfaceOrientation: Int
      let app: Frame
      let native: Frame
      let oriented: Frame
    }

    struct WindowContentCase: Decodable {
      struct Offset: Decodable { let width, height: Double }
      let name: String
      let reportedBox: Frame
      let viewportBox: Frame
      let offset: Offset?
    }

    let constants: Constants
    let quarterTurnCases: [QuarterTurnCase]
    let rotationCases: [RotationCase]
    let windowContentCases: [WindowContentCase]
  }

  /// Identity in portrait/unknown, 90° per landscape, 180° upside-down.
  func testNativeSynthesizedPointRotatesByInterfaceOrientation() {
    let portrait = CGRect(x: 0, y: 0, width: 834, height: 1210)
    let landscape = CGRect(x: 0, y: 0, width: 1210, height: 834)
    let offsetLandscape = CGRect(x: 10, y: 20, width: 1210, height: 834)
    // (frame, UIInterfaceOrientation, expected native point) for a tap at (170, 268).
    let cases: [(CGRect, Int, CGPoint)] = [
      (portrait, RunnerInterfaceOrientation.portrait, CGPoint(x: 170, y: 268)),
      (landscape, RunnerInterfaceOrientation.landscapeRight, CGPoint(x: 566, y: 170)),
      (landscape, RunnerInterfaceOrientation.landscapeLeft, CGPoint(x: 268, y: 1040)),
      (portrait, RunnerInterfaceOrientation.portraitUpsideDown, CGPoint(x: 664, y: 942)),
      (portrait, RunnerInterfaceOrientation.unknown, CGPoint(x: 170, y: 268)),
    ]
    for (frame, orientation, expected) in cases {
      XCTAssertEqual(
        CoordinateSpaceRotation.native(
          point: CGPoint(x: 170, y: 268),
          in: frame,
          interfaceOrientation: orientation
        ),
        expected,
        "interfaceOrientation \(orientation)"
      )
    }
    XCTAssertEqual(
      CoordinateSpaceRotation.native(
        point: CGPoint(x: 180, y: 288),
        in: offsetLandscape,
        interfaceOrientation: RunnerInterfaceOrientation.landscapeLeft
      ),
      CGPoint(x: 288, y: 1030),
      "a frame offset from the screen never moves the turned point (#3899)"
    )
  }

  /// Capture rotates back with the exact inverse of what dispatch rotates forward. A landscape
  /// rotation that drifts on one side only fails here; the two paths cannot disagree silently.
  func testOrientationRotationRoundTripsBetweenInterfaceAndNativeSpace() {
    let orientations = [
      RunnerInterfaceOrientation.portrait,
      RunnerInterfaceOrientation.portraitUpsideDown,
      RunnerInterfaceOrientation.landscapeRight,
      RunnerInterfaceOrientation.landscapeLeft,
      RunnerInterfaceOrientation.unknown,
    ]
    let frames = [
      CGRect(x: 0, y: 0, width: 402, height: 874),
      CGRect(x: 0, y: 0, width: 874, height: 402),
      CGRect(x: 12, y: 24, width: 834, height: 1194),
    ]
    for frame in frames {
      for orientation in orientations {
        for point in [
          CGPoint(x: 0, y: 0),
          CGPoint(x: 170.5, y: 268),
          CGPoint(x: 401, y: 873),
        ] {
          let native = CoordinateSpaceRotation.native(
            point: point,
            in: frame,
            interfaceOrientation: orientation
          )
          XCTAssertEqual(
            CoordinateSpaceRotation.oriented(
              point: native,
              in: frame,
              interfaceOrientation: orientation
            ),
            point,
            "point (\(point.x), \(point.y)) frame \(frame) orientation \(orientation)"
          )
        }
      }
    }
  }

  /// The measured landscape keyboard (#2612): the plane arrives as a strip on the left edge in the
  /// device's native space and has to come back as the band docked at the bottom of the app's
  /// viewport. `y 198` is not a guess — it is what the runner's live `app.keyboards` query answered
  /// for the same keyboard on the same screen, and the screenshot draws the keys there.
  func testDeviceNativeGeometryRestoresTheMeasuredLandscapeKeyboardBand() {
    let landscape = RunnerInterfaceOrientation.landscapeRight
    let appFrame = CGRect(x: 0, y: 0, width: 874, height: 402)
    let space = SnapshotGeometrySpace.space(
      reportedBySurfaceHost: true,
      reportedFrame: CGRect(x: 0, y: 0, width: 402, height: 874),
      inheritedFrom: .appOrientation,
      viewport: .reported(box: appFrame, interfaceOrientation: landscape)
    )
    XCTAssertEqual(space, deviceNative(appFrame, landscape))

    // Reported on iPhone 17 Pro (iOS 26.2), landscape, system keyboard over the fixture's form.
    XCTAssertEqual(
      space.orientedFrame(of: CGRect(x: 0, y: 0, width: 402, height: 874)),
      appFrame
    )
    XCTAssertEqual(
      space.orientedFrame(of: CGRect(x: 2, y: 75, width: 202, height: 724)),
      CGRect(x: 75, y: 198, width: 724, height: 202)
    )
    XCTAssertEqual(
      space.orientedFrame(of: CGRect(x: 154, y: 77, width: 45, height: 72)),
      CGRect(x: 77, y: 203, width: 72, height: 45)
    )
    XCTAssertEqual(
      space.orientedFrame(of: CGRect(x: 0, y: 8, width: 65, height: 68)),
      CGRect(x: 8, y: 337, width: 68, height: 65)
    )
    // A zero-area padding key stays zero-area: it carries no geometry for anything to measure.
    XCTAssertEqual(
      space.orientedFrame(of: CGRect(x: 204, y: 75, width: 0, height: 0)),
      CGRect(x: 75, y: 198, width: 0, height: 0)
    )
  }

  /// Which windows declare a space, and when the capture leaves geometry alone.
  func testGeometrySpaceIsDeclaredByAQuarterTurnedWindowOnly() {
    let appFrame = CGRect(x: 0, y: 0, width: 874, height: 402)
    let rotated = CGRect(x: 0, y: 0, width: 402, height: 874)
    let nativeSpace = SnapshotGeometrySpace.space(
      reportedBySurfaceHost: true,
      reportedFrame: rotated,
      inheritedFrom: .appOrientation,
      viewport: .reported(
        box: appFrame,
        interfaceOrientation: RunnerInterfaceOrientation.landscapeRight
      )
    )

    // The app's own window reports the app's box, and so does a hosted surface that already
    // tracks the interface rotation (`UITextEffectsWindow` does).
    XCTAssertEqual(
      SnapshotGeometrySpace.space(
        reportedBySurfaceHost: true,
        reportedFrame: appFrame,
        inheritedFrom: nativeSpace,
        viewport: .reported(
          box: appFrame,
          interfaceOrientation: RunnerInterfaceOrientation.landscapeRight
        )
      ),
      .appOrientation
    )
    // Anything that is not a window inherits: a key under the keyboard window stays native-space.
    XCTAssertEqual(
      SnapshotGeometrySpace.space(
        reportedBySurfaceHost: SnapshotGeometrySpace.isSurfaceHost(
          isWindow: false,
          parentIsWindow: false
        ),
        reportedFrame: CGRect(x: 154, y: 77, width: 45, height: 72),
        inheritedFrom: nativeSpace,
        viewport: .reported(
          box: appFrame,
          interfaceOrientation: RunnerInterfaceOrientation.landscapeRight
        )
      ),
      nativeSpace
    )
    // No orientation named: nothing was declared, so the capture publishes what the platform reported
    // rather than inventing a rotation.
    let unnamed = SnapshotGeometrySpace.space(
      reportedBySurfaceHost: true,
      reportedFrame: rotated,
      inheritedFrom: .appOrientation,
      viewport: .reported(box: appFrame, interfaceOrientation: RunnerInterfaceOrientation.unknown)
    )
    XCTAssertEqual(unnamed, .appOrientation)
    XCTAssertEqual(
      unnamed.orientedFrame(of: CGRect(x: 154, y: 77, width: 45, height: 72)),
      CGRect(x: 154, y: 77, width: 45, height: 72)
    )
    // A portrait app cannot be quarter-turned either, however the box is reported.
    XCTAssertEqual(
      SnapshotGeometrySpace.space(
        reportedBySurfaceHost: true,
        reportedFrame: rotated,
        inheritedFrom: .appOrientation,
        viewport: .reported(
          box: CGRect(x: 16, y: 24, width: 874, height: 402),
          interfaceOrientation: RunnerInterfaceOrientation.portrait
        )
      ),
      .appOrientation
    )
    // Only a reported viewport carries an orientation: no box, or a box the capture derived from
    // its own root, cannot anchor a rotation (#2891).
    for viewport in [SnapshotViewport.missing(reason: .notProvided), .derived(box: appFrame)] {
      XCTAssertEqual(
        SnapshotGeometrySpace.space(
          reportedBySurfaceHost: true,
          reportedFrame: rotated,
          inheritedFrom: .appOrientation,
          viewport: viewport
        ),
        .appOrientation
      )
    }
    // A square app cannot be told from its own quarter turn, so its geometry is left alone.
    let square = CGRect(x: 0, y: 0, width: 800, height: 800)
    XCTAssertEqual(
      SnapshotGeometrySpace.space(
        reportedBySurfaceHost: true,
        reportedFrame: square,
        inheritedFrom: .appOrientation,
        viewport: .reported(
          box: square,
          interfaceOrientation: RunnerInterfaceOrientation.landscapeRight
        )
      ),
      .appOrientation
    )
  }

  /// Where a turned box has to appear before it declares a space.
  func testOnlyASurfaceHostDeclaresTheCoordinateSpaceOfItsSubtree() {
    let appFrame = CGRect(x: 0, y: 0, width: 874, height: 402)
    let turned = CGRect(x: 0, y: 0, width: 402, height: 874)
    let landscape = RunnerInterfaceOrientation.landscapeRight

    // XCTest gives `UIRemoteKeyboardWindow` the app's own box and its child the turned one, so the
    // surface below a window is a host too.
    XCTAssertTrue(SnapshotGeometrySpace.isSurfaceHost(isWindow: false, parentIsWindow: true))
    XCTAssertFalse(SnapshotGeometrySpace.isSurfaceHost(isWindow: false, parentIsWindow: false))

    let windowSpace = SnapshotGeometrySpace.space(
      reportedBySurfaceHost: true,
      reportedFrame: appFrame,
      inheritedFrom: .appOrientation,
      viewport: .reported(box: appFrame, interfaceOrientation: landscape)
    )
    XCTAssertEqual(windowSpace, .appOrientation)
    let surfaceSpace = SnapshotGeometrySpace.space(
      reportedBySurfaceHost: true,
      reportedFrame: turned,
      inheritedFrom: windowSpace,
      viewport: .reported(box: appFrame, interfaceOrientation: landscape)
    )
    XCTAssertEqual(surfaceSpace, deviceNative(appFrame, landscape))
    // Deep in the tree a turned box is content reporting large bounds, not a hosted surface: it keeps
    // the space it inherited rather than rewriting the space below it.
    XCTAssertEqual(
      SnapshotGeometrySpace.space(
        reportedBySurfaceHost: false,
        reportedFrame: turned,
        inheritedFrom: windowSpace,
        viewport: .reported(box: appFrame, interfaceOrientation: landscape)
      ),
      .appOrientation
    )
  }

  /// Golden parity table (#2612): every case in contracts/fixtures/window-coordinate-space.json
  /// must agree with the vitest twin
  /// (packages/platform-apple/src/snapshot-source/window-coordinate-space.test.ts). Add
  /// cases there, never fork the rule. Detection is replayed under both landscape turns, because
  /// which window declares the native space cannot depend on which way the app is turned; the
  /// rotation rows carry their own orientation. The window-content rows (#3899) replay here alone:
  /// the bridge guest refuses a windowed tree before the vitest twin's decoder can read one.
  func testWindowCoordinateSpaceMatchesGoldenParityTable() throws {
    let fixture = try loadWindowCoordinateSpaceFixture()
    XCTAssertFalse(fixture.quarterTurnCases.isEmpty, "parity table must not be empty")
    XCTAssertFalse(fixture.rotationCases.isEmpty, "parity table must not be empty")
    XCTAssertFalse(fixture.windowContentCases.isEmpty, "parity table must not be empty")
    XCTAssertEqual(
      fixture.constants.quarterTurnTolerance,
      SnapshotGeometrySpace.quarterTurnTolerance,
      "the tolerance is the table's, not this file's"
    )
    for testCase in fixture.quarterTurnCases {
      let appFrame = testCase.app.cgRect
      for interfaceOrientation in [
        RunnerInterfaceOrientation.landscapeRight, RunnerInterfaceOrientation.landscapeLeft
      ] {
        let expected: SnapshotGeometrySpace = testCase.quarterTurned
          ? deviceNative(appFrame, interfaceOrientation)
          : .appOrientation
        XCTAssertEqual(
          SnapshotGeometrySpace.space(
            reportedBySurfaceHost: true,
            reportedFrame: testCase.window.cgRect,
            inheritedFrom: .appOrientation,
            viewport: .reported(box: appFrame, interfaceOrientation: interfaceOrientation)
          ),
          expected,
          "\(testCase.name) (interfaceOrientation \(interfaceOrientation))"
        )
      }
    }
    for testCase in fixture.rotationCases {
      XCTAssertEqual(
        CoordinateSpaceRotation.oriented(
          rect: testCase.native.cgRect,
          in: testCase.app.cgRect,
          interfaceOrientation: testCase.interfaceOrientation
        ),
        testCase.oriented.cgRect,
        testCase.name
      )
    }
    for testCase in fixture.windowContentCases {
      XCTAssertEqual(
        SnapshotContentTranslation.offset(reportedBox: testCase.reportedBox.cgRect, viewportBox: testCase.viewportBox.cgRect),
        testCase.offset.map { CGSize(width: $0.width, height: $0.height) },
        testCase.name
      )
    }
  }

  /// A placed window translates a content-space frame by its exact screen origin; a window frame
  /// that cannot answer translates nothing (#5798).
  func testScreenSpaceFrameTranslatesOnlyAPlacedWindowOrigin() {
    let content = CGRect(x: 10, y: 20, width: 50, height: 60)
    XCTAssertEqual(
      SnapshotContentTranslation.screenSpaceFrame(content, windowFrame: CGRect(x: 100, y: 200, width: 400, height: 800)),
      CGRect(x: 110, y: 220, width: 50, height: 60),
      "a placed window's origin is the vector"
    )
    XCTAssertEqual(
      SnapshotContentTranslation.screenSpaceFrame(content, windowFrame: CGRect(x: 0.5, y: 0.25, width: 400, height: 800)),
      CGRect(x: 10.5, y: 20.25, width: 50, height: 60),
      "a small nonzero offset translates exactly, not by a tolerance"
    )
    XCTAssertEqual(
      SnapshotContentTranslation.screenSpaceFrame(content, windowFrame: CGRect(x: 0, y: 0, width: 400, height: 800)),
      content,
      "a window at the screen origin needs no translation"
    )
    XCTAssertEqual(
      SnapshotContentTranslation.screenSpaceFrame(content, windowFrame: nil),
      content,
      "no window translates nothing"
    )
    XCTAssertEqual(
      SnapshotContentTranslation.screenSpaceFrame(content, windowFrame: .null),
      content,
      "a window frame that cannot answer translates nothing; an origin is never invented"
    )
  }

  private func deviceNative(_ appFrame: CGRect, _ interfaceOrientation: Int) -> SnapshotGeometrySpace {
    guard case .reported(let box, _) = SnapshotViewport.reported(box: appFrame) else {
      preconditionFailure("\(appFrame) is not a viewport box")
    }
    return .deviceNative(appFrame: box, interfaceOrientation: interfaceOrientation)
  }

  private func loadWindowCoordinateSpaceFixture() throws -> WindowCoordinateSpaceFixture {
    let fixtureURL = contractsFixtureURL("window-coordinate-space.json")
    return try JSONDecoder().decode(
      WindowCoordinateSpaceFixture.self,
      from: Data(contentsOf: fixtureURL)
    )
  }

  /// Application → the app's own Window → a surface host reporting the turned box (which declares
  /// the device's native space for its subtree) → the content whose reported frame must come back.
  private func turnedSubtree(app: CGRect, reportedLeaf: CGRect) -> [RawAXNode] {
    let turnedHostBox = CGRect(x: app.origin.x, y: app.origin.y, width: app.height, height: app.width)
    return [
      coordinateNode(0, "Application", app, nil, 0),
      coordinateNode(1, "Window", app, 0, 1),
      coordinateNode(2, "Other", turnedHostBox, 1, 2),
      coordinateNode(3, "Button", reportedLeaf, 2, 3),
    ]
  }

  private func coordinateNode(
    _ index: Int, _ type: String, _ rect: CGRect, _ parent: Int?, _ depth: Int,
    label: String? = nil, isRemote: Bool = false
  ) -> RawAXNode {
    RawAXNode(
      index: index, type: type, label: label, identifier: nil, value: nil,
      rect: SnapshotRect(x: rect.minX, y: rect.minY, width: rect.width, height: rect.height),
      enabled: true, focused: nil, selected: nil, hittable: false,
      depth: depth, parentIndex: parent, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: isRemote
    )
  }

  /// The one normalization pass is where capture turns geometry, so the golden table's rotation rows
  /// are replayed through a real tree, not just the raw rotation: a quarter turn comes back in the
  /// app's space, while a half turn, an unnamed orientation, or a square app box stays as reported.
  func testNormalizedReplaysRotationCasesThroughATwoWindowTree() throws {
    let fixture = try loadWindowCoordinateSpaceFixture()
    for testCase in fixture.rotationCases {
      let app = testCase.app.cgRect
      let namesQuarterTurn =
        testCase.interfaceOrientation == RunnerInterfaceOrientation.landscapeLeft
        || testCase.interfaceOrientation == RunnerInterfaceOrientation.landscapeRight
      let squareApp = abs(app.width - app.height) <= SnapshotGeometrySpace.quarterTurnTolerance
      let expected = (namesQuarterTurn && !squareApp) ? testCase.oriented : testCase.native
      let normalized = SnapshotGeometrySpace.normalized(
        nodes: turnedSubtree(app: app, reportedLeaf: testCase.native.cgRect),
        viewport: .reported(box: app, interfaceOrientation: testCase.interfaceOrientation)
      )
      XCTAssertEqual(normalized.count, 4)
      XCTAssertEqual(normalized[3].rect.cgRect, expected.cgRect, testCase.name)
    }
  }

  /// The measured iPhone 17 Pro landscape keyboard (#2612) driven through the pass: the key plane
  /// returns as the band docked at the bottom, `q` lands on the band and is actionable once turned.
  func testNormalizedRestoresTheMeasuredLandscapeKeyboardBand() {
    let app = CGRect(x: 0, y: 0, width: 874, height: 402)
    let turnedHostBox = CGRect(x: 0, y: 0, width: 402, height: 874)
    let acquired = [
      coordinateNode(0, "Application", app, nil, 0, label: "app"),
      coordinateNode(1, "Window", app, 0, 1, label: "window"),
      coordinateNode(2, "Other", turnedHostBox, 1, 2, label: "plane"),
      coordinateNode(3, "Key", CGRect(x: 2, y: 75, width: 202, height: 724), 2, 3, label: "planeBand"),
      coordinateNode(4, "Key", CGRect(x: 154, y: 77, width: 45, height: 72), 2, 3, label: "q"),
    ]
    let normalized = SnapshotGeometrySpace.normalized(
      nodes: acquired,
      viewport: .reported(box: app, interfaceOrientation: RunnerInterfaceOrientation.landscapeRight)
    )
    XCTAssertEqual(
      normalized.first { $0.label == "planeBand" }?.rect,
      SnapshotRect(x: 75, y: 198, width: 724, height: 202)
    )
    let keyQ = normalized.first { $0.label == "q" }
    XCTAssertEqual(keyQ?.rect, SnapshotRect(x: 77, y: 203, width: 72, height: 45))
    XCTAssertEqual(keyQ?.hittable, true)
    XCTAssertEqual(normalized.first?.hittable, false)
  }

  /// The query-sweep tier's flat nodes hang off a synthetic root reporting the app's own box under an
  /// unnamed orientation, so nothing declares a native space: the pass returns the tree unchanged and
  /// only recomputes hittability from the app-space frame.
  func testNormalizedLeavesAWindowlessFlatTreeUnplaced() {
    let app = CGRect(x: 0, y: 0, width: 874, height: 402)
    let onscreen = CGRect(x: 100, y: 100, width: 40, height: 20)
    let offscreen = CGRect(x: 900, y: 10, width: 40, height: 20)
    let acquired = [
      coordinateNode(0, "Application", app, nil, 0),
      coordinateNode(1, "Button", onscreen, 0, 1),
      coordinateNode(2, "Button", offscreen, 0, 1),
    ]
    let normalized = SnapshotGeometrySpace.normalized(
      nodes: acquired,
      viewport: .reported(box: app, interfaceOrientation: RunnerInterfaceOrientation.unknown)
    )
    XCTAssertEqual(normalized.map(\.rect), acquired.map(\.rect))
    XCTAssertEqual(normalized[1].hittable, true)
    XCTAssertEqual(normalized[2].hittable, false)
    XCTAssertEqual(normalized[0].hittable, false)
  }

  /// Without a viewport box the pass turns nothing and cannot decide containment, so a child's
  /// `hittable` is absent rather than declared; a disabled child is still declared `false` (#2891).
  func testNormalizedWithoutAViewportLeavesContainmentUndecided() {
    let app = CGRect(x: 0, y: 0, width: 874, height: 402)
    let acquired = turnedSubtree(app: app, reportedLeaf: CGRect(x: 100, y: 100, width: 40, height: 20))
    let normalized = SnapshotGeometrySpace.normalized(
      nodes: acquired,
      viewport: .missing(reason: .notProvided)
    )
    XCTAssertEqual(normalized.map(\.rect), acquired.map(\.rect))
    XCTAssertEqual(normalized[0].hittable, false)
    XCTAssertNil(normalized[3].hittable)

    let disabled = RawAXNode(
      index: 1, type: "Button", label: nil, identifier: nil, value: nil,
      rect: SnapshotRect(x: 100, y: 100, width: 40, height: 20),
      enabled: false, focused: nil, selected: nil, hittable: true,
      depth: 1, parentIndex: 0, hiddenContentAbove: nil, hiddenContentBelow: nil
    )
    XCTAssertEqual(
      SnapshotGeometrySpace.normalized(
        nodes: [acquired[0], disabled],
        viewport: .missing(reason: .notProvided)
      )[1].hittable,
      false
    )
  }

  /// #3899: a placed window's subtree publishes at its screen position, while the system windows
  /// under it and a window at the screen origin keep what the platform reported.
  func testNormalizedTranslatesOnlyAPlacedWindowsSubtree() {
    let windowOnScreen = CGRect(x: 224, y: 207, width: 386, height: 682)
    let reportedRoot = CGRect(x: 0, y: 0, width: 386, height: 682)
    let acquired = [
      coordinateNode(0, "Application", reportedRoot, nil, 0),
      coordinateNode(1, "Window", reportedRoot, 0, 1),
      coordinateNode(2, "Other", reportedRoot, 1, 2),
      coordinateNode(3, "Button", CGRect(x: 335, y: 14, width: 37, height: 36), 2, 3, label: "Add"),
      coordinateNode(4, "Window", CGRect(x: 0, y: 925, width: 834, height: 282), 0, 1, label: "keyboard"),
      coordinateNode(5, "Key", CGRect(x: 300, y: 1100, width: 60, height: 60), 4, 2),
      coordinateNode(6, "Window", CGRect(x: 0, y: 0, width: 834, height: 1210), 0, 1, label: "springboard"),
      coordinateNode(7, "Alert", CGRect(x: 300, y: 500, width: 240, height: 160), 6, 2),
    ]
    func normalized(viewport: CGRect) -> [RawAXNode] {
      SnapshotGeometrySpace.normalized(
        nodes: acquired,
        viewport: .reported(box: viewport, interfaceOrientation: RunnerInterfaceOrientation.portrait)
      )
    }
    let reported = acquired.map(\.rect.cgRect)
    let placedNodes = normalized(viewport: windowOnScreen)
    let placed = placedNodes.map(\.rect.cgRect)
    XCTAssertEqual(Array(placed[0...2]), [windowOnScreen, windowOnScreen, windowOnScreen])
    XCTAssertEqual(placed[3], CGRect(x: 559, y: 221, width: 37, height: 36), "Add draws at (559,221)")
    XCTAssertEqual(placedNodes[3].hittable, true, "hittability reads the translated frame")
    XCTAssertEqual(Array(placed[4...]), Array(reported[4...]), "system windows already report screen space")
    XCTAssertEqual(normalized(viewport: reportedRoot).map(\.rect.cgRect), reported, "a window at the screen origin is unchanged")
  }

  func testPlacedWindowPreservesScreenSpaceAuthSheetInRegularSnapshot() throws {
    let screenBox = CGRect(x: 270, y: 0, width: 417, height: 1210)
    let localBox = CGRect(origin: .zero, size: screenBox.size)
    let cancel = CGRect(x: 336, y: 42, width: 44, height: 44)
    let viewport = SnapshotViewport.reported(box: screenBox, interfaceOrientation: RunnerInterfaceOrientation.portrait)
    let nodes = SnapshotGeometrySpace.normalized(
      nodes: [
        coordinateNode(0, "Application", localBox, nil, 0),
        coordinateNode(1, "Window", localBox, 0, 1),
        coordinateNode(2, "Other", localBox, 1, 2),
        coordinateNode(3, "Other", screenBox, 2, 3, isRemote: true),
        coordinateNode(4, "Button", cancel, 3, 4, label: "Cancel", isRemote: true),
      ],
      viewport: viewport
    )
    let regular = SnapshotVisibilityFold.fold(nodes, viewport: viewport, interactiveOnly: false, policy: .cursorProjected)
    let control = try XCTUnwrap(regular.nodes.first { $0.raw.label == "Cancel" })
    XCTAssertEqual(control.effectiveRect.cgRect, cancel)
    XCTAssertEqual(control.raw.hittable, true)
  }

  func testLocalRemoteRootMatchingAnUntranslatedAncestorKeepsWindowOffset() {
    let screen = CGRect(x: 0, y: 0, width: 834, height: 1210)
    let placed = CGRect(x: 270, y: 0, width: 417, height: 1210)
    let local = CGRect(origin: .zero, size: placed.size)
    let nodes = SnapshotGeometrySpace.normalized(
      nodes: [
        coordinateNode(0, "Application", screen, nil, 0),
        coordinateNode(1, "Window", local, 0, 1),
        coordinateNode(2, "Other", local, 1, 2),
        coordinateNode(3, "Other", screen, 2, 3, isRemote: true),
        coordinateNode(4, "Button", CGRect(x: 66, y: 42, width: 44, height: 44), 3, 4, isRemote: true),
      ],
      viewport: .reported(box: placed, interfaceOrientation: RunnerInterfaceOrientation.portrait)
    )
    XCTAssertEqual(nodes[4].rect.x, 336)
  }

  func testNormalizedPreservesRemoteSurfaceHostsAndTranslatesOnlyRemoteSheets() {
    // 1. Remote system windows under a placed iPad window keep their screen coordinates.
    let windowOnScreen = CGRect(x: 224, y: 207, width: 386, height: 682)
    let reportedRoot = CGRect(x: 0, y: 0, width: 386, height: 682)
    let placedNodes = SnapshotGeometrySpace.normalized(
      nodes: [
        RawAXNode(index: 0, type: "Application", label: nil, identifier: nil, value: nil, rect: SnapshotRect(reportedRoot), enabled: true, focused: nil, selected: nil, hittable: false, depth: 0, parentIndex: nil, hiddenContentAbove: nil, hiddenContentBelow: nil),
        RawAXNode(index: 1, type: "Window", label: nil, identifier: nil, value: nil, rect: SnapshotRect(reportedRoot), enabled: true, focused: nil, selected: nil, hittable: false, depth: 1, parentIndex: 0, hiddenContentAbove: nil, hiddenContentBelow: nil),
        RawAXNode(index: 2, type: "Window", label: "keyboard", identifier: nil, value: nil, rect: SnapshotRect(x: 0, y: 925, width: 834, height: 282), enabled: true, focused: nil, selected: nil, hittable: false, depth: 1, parentIndex: 0, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
        RawAXNode(index: 3, type: "Key", label: nil, identifier: nil, value: nil, rect: SnapshotRect(x: 300, y: 1100, width: 60, height: 60), enabled: true, focused: nil, selected: nil, hittable: false, depth: 2, parentIndex: 2, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
      ],
      viewport: .reported(box: windowOnScreen, interfaceOrientation: RunnerInterfaceOrientation.portrait)
    )
    XCTAssertEqual(placedNodes[2].rect, SnapshotRect(x: 0, y: 925, width: 834, height: 282))
    XCTAssertEqual(placedNodes[3].rect, SnapshotRect(x: 300, y: 1100, width: 60, height: 60))

    // 2. Remote landscape keyboard window still rotates (#2612) because space(...) runs first.
    let landscape = CGRect(x: 0, y: 0, width: 874, height: 402)
    let turnedHostBox = CGRect(x: 0, y: 0, width: 402, height: 874)
    let landscapeNodes = SnapshotGeometrySpace.normalized(
      nodes: [
        RawAXNode(index: 0, type: "Application", label: "app", identifier: nil, value: nil, rect: SnapshotRect(landscape), enabled: true, focused: nil, selected: nil, hittable: false, depth: 0, parentIndex: nil, hiddenContentAbove: nil, hiddenContentBelow: nil),
        RawAXNode(index: 1, type: "Window", label: "window", identifier: nil, value: nil, rect: SnapshotRect(landscape), enabled: true, focused: nil, selected: nil, hittable: false, depth: 1, parentIndex: 0, hiddenContentAbove: nil, hiddenContentBelow: nil),
        RawAXNode(index: 2, type: "Other", label: "plane", identifier: nil, value: nil, rect: SnapshotRect(turnedHostBox), enabled: true, focused: nil, selected: nil, hittable: false, depth: 2, parentIndex: 1, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
        RawAXNode(index: 3, type: "Key", label: "planeBand", identifier: nil, value: nil, rect: SnapshotRect(x: 2, y: 75, width: 202, height: 724), enabled: true, focused: nil, selected: nil, hittable: false, depth: 3, parentIndex: 2, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
        RawAXNode(index: 4, type: "Key", label: "q", identifier: nil, value: nil, rect: SnapshotRect(x: 154, y: 77, width: 45, height: 72), enabled: true, focused: nil, selected: nil, hittable: false, depth: 3, parentIndex: 2, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
      ],
      viewport: .reported(box: landscape, interfaceOrientation: RunnerInterfaceOrientation.landscapeRight)
    )
    XCTAssertEqual(landscapeNodes[3].rect, SnapshotRect(x: 75, y: 198, width: 724, height: 202))
    XCTAssertEqual(landscapeNodes[4].rect, SnapshotRect(x: 77, y: 203, width: 72, height: 45))
    XCTAssertEqual(landscapeNodes[4].hittable, true)

    // 3. Out-of-process sheet translates by its non-remote host origin (even across a wrapper).
    let screen = CGRect(x: 0, y: 0, width: 430, height: 932)
    let sheetHost = CGRect(x: 0, y: 135, width: 430, height: 797)
    let remoteLocal = CGRect(x: 0, y: 0, width: 430, height: 797)
    let sheetNodes = SnapshotGeometrySpace.normalized(
      nodes: [
        RawAXNode(index: 0, type: "Application", label: "App", identifier: nil, value: nil, rect: SnapshotRect(screen), enabled: true, focused: nil, selected: nil, hittable: false, depth: 0, parentIndex: nil, hiddenContentAbove: nil, hiddenContentBelow: nil),
        RawAXNode(index: 1, type: "Other", label: nil, identifier: nil, value: nil, rect: SnapshotRect(sheetHost), enabled: true, focused: nil, selected: nil, hittable: false, depth: 1, parentIndex: 0, hiddenContentAbove: nil, hiddenContentBelow: nil),
        RawAXNode(index: 2, type: "Other", label: nil, identifier: nil, value: nil, rect: SnapshotRect(screen), enabled: true, focused: nil, selected: nil, hittable: false, depth: 2, parentIndex: 1, hiddenContentAbove: nil, hiddenContentBelow: nil),
        RawAXNode(index: 3, type: "Other", label: nil, identifier: nil, value: nil, rect: SnapshotRect(remoteLocal), enabled: true, focused: nil, selected: nil, hittable: false, depth: 3, parentIndex: 2, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
        RawAXNode(index: 4, type: "SearchField", label: "Search", identifier: nil, value: nil, rect: SnapshotRect(x: 16, y: 705, width: 398, height: 44), enabled: true, focused: nil, selected: nil, hittable: false, depth: 4, parentIndex: 3, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
        RawAXNode(index: 5, type: "Other", label: nil, identifier: nil, value: nil, rect: SnapshotRect(sheetHost), enabled: true, focused: nil, selected: nil, hittable: false, depth: 3, parentIndex: 2, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
        RawAXNode(index: 6, type: "Button", label: "Cancel", identifier: nil, value: nil, rect: SnapshotRect(x: 16, y: 155, width: 44, height: 44), enabled: true, focused: nil, selected: nil, hittable: false, depth: 4, parentIndex: 5, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
      ],
      viewport: .reported(box: screen, interfaceOrientation: RunnerInterfaceOrientation.portrait)
    )
    XCTAssertEqual(sheetNodes[4].rect, SnapshotRect(x: 16, y: 840, width: 398, height: 44))
    XCTAssertEqual(sheetNodes[4].hittable, true)
    XCTAssertEqual(sheetNodes[6].rect, SnapshotRect(x: 16, y: 155, width: 44, height: 44))

    // 4. Remote content under a WebView ancestor is never translated, even for scrolled/inset children.
    let webViewScreen = CGRect(x: 0, y: 0, width: 402, height: 874)
    let webViewHost = CGRect(x: 0, y: 100, width: 402, height: 774)
    let webViewLocal = CGRect(x: 0, y: 0, width: 402, height: 774)
    let webViewNodes = SnapshotGeometrySpace.normalized(
      nodes: [
        RawAXNode(index: 0, type: "Application", label: "App", identifier: nil, value: nil, rect: SnapshotRect(webViewScreen), enabled: true, focused: nil, selected: nil, hittable: false, depth: 0, parentIndex: nil, hiddenContentAbove: nil, hiddenContentBelow: nil),
        RawAXNode(index: 1, type: "WebView", label: "Fixture", identifier: nil, value: nil, rect: SnapshotRect(webViewHost), enabled: true, focused: nil, selected: nil, hittable: false, depth: 1, parentIndex: 0, hiddenContentAbove: nil, hiddenContentBelow: nil),
        RawAXNode(index: 2, type: "Other", label: nil, identifier: nil, value: nil, rect: SnapshotRect(webViewLocal), enabled: true, focused: nil, selected: nil, hittable: false, depth: 2, parentIndex: 1, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
        RawAXNode(index: 3, type: "Link", label: "Scrolled", identifier: nil, value: nil, rect: SnapshotRect(x: 0, y: -200, width: 402, height: 1800), enabled: true, focused: nil, selected: nil, hittable: false, depth: 3, parentIndex: 2, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
        RawAXNode(index: 4, type: "Link", label: "Inset", identifier: nil, value: nil, rect: SnapshotRect(x: 20, y: 140, width: 120, height: 24), enabled: true, focused: nil, selected: nil, hittable: false, depth: 3, parentIndex: 2, hiddenContentAbove: nil, hiddenContentBelow: nil, isRemote: true),
      ],
      viewport: .reported(box: webViewScreen, interfaceOrientation: RunnerInterfaceOrientation.portrait)
    )
    XCTAssertEqual(webViewNodes[3].rect, SnapshotRect(x: 0, y: -200, width: 402, height: 1800))
    XCTAssertEqual(webViewNodes[4].rect, SnapshotRect(x: 20, y: 140, width: 120, height: 24))
  }

  func testNormalizedOfAnEmptyArrayIsEmpty() {
    XCTAssertEqual(
      SnapshotGeometrySpace.normalized(
        nodes: [],
        viewport: .reported(
          box: CGRect(x: 0, y: 0, width: 874, height: 402),
          interfaceOrientation: RunnerInterfaceOrientation.landscapeRight
        )
      ),
      []
    )
  }

}
