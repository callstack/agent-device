import Foundation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
import AgentDeviceSnapshotPresentation
import XCTest

private struct SystemSurfaceHostFixture: Decodable {
  struct Host: Decodable {
    let bundleId: String
    let kind: String
  }
  let hosts: [Host]
}

extension RunnerTests {
  func testSystemSurfaceHostRegistryMirrorsGoldenFixture() throws {
    let fixtureURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent() // UnitTests
      .deletingLastPathComponent() // AgentDeviceRunnerUITests
      .deletingLastPathComponent() // AgentDeviceRunner
      .deletingLastPathComponent() // runner
      .deletingLastPathComponent() // apple
      .deletingLastPathComponent() // repo root
      .appendingPathComponent("contracts")
      .appendingPathComponent("fixtures")
      .appendingPathComponent("ios-system-surface-hosts.json")
    let fixture = try JSONDecoder().decode(
      SystemSurfaceHostFixture.self,
      from: Data(contentsOf: fixtureURL)
    )
    let registry = SystemSurfaceHostRegistry.hosts.map { [$0.bundleId, $0.kind.rawValue] }
    let golden = fixture.hosts.map { [$0.bundleId, $0.kind] }
    XCTAssertEqual(registry, golden, "SystemSurfaceHostRegistry drifted from the golden fixture")
  }

  func testFullScreenGeometryNeedsTheWholeScreenInTheGivenOrientation() {
    let portraitSize = CGSize(width: 393, height: 852)
    let portrait = CGRect(origin: .zero, size: portraitSize)
    let landscape = CGRect(x: 0, y: 0, width: 852, height: 393)
    // What an iPhone 16 reports in landscape-right.
    let roundedLandscape = CGRect(x: 0, y: -2.8421709430404007e-14, width: 852, height: 393)
    let cases: [(String, CGRect?, Int, CGSize, CGRect?)] = [
      ("portrait", portrait, RunnerInterfaceOrientation.portrait, portraitSize, portrait),
      ("unknown", portrait, RunnerInterfaceOrientation.unknown, portraitSize, portrait),
      ("upside down", portrait, RunnerInterfaceOrientation.portraitUpsideDown, portraitSize, portrait),
      ("landscape left", landscape, RunnerInterfaceOrientation.landscapeLeft, portraitSize, landscape),
      ("landscape right", roundedLandscape, RunnerInterfaceOrientation.landscapeRight, portraitSize, landscape),
      ("landscape frame, unknown turn", landscape, RunnerInterfaceOrientation.unknown, portraitSize, nil),
      ("landscape frame, portrait turn", landscape, RunnerInterfaceOrientation.portrait, portraitSize, nil),
      ("portrait frame, landscape turn", portrait, RunnerInterfaceOrientation.landscapeLeft, portraitSize, nil),
      ("moved", landscape.offsetBy(dx: 1, dy: 0), RunnerInterfaceOrientation.landscapeLeft, portraitSize, nil),
      ("inset", portrait.insetBy(dx: 20, dy: 0), RunnerInterfaceOrientation.portrait, portraitSize, nil),
      ("null", .null, RunnerInterfaceOrientation.portrait, portraitSize, nil),
      ("empty", .zero, RunnerInterfaceOrientation.portrait, portraitSize, nil),
      ("missing", nil, RunnerInterfaceOrientation.portrait, portraitSize, nil),
      ("unmeasured screen", portrait, RunnerInterfaceOrientation.portrait, .zero, nil),
    ]
    for (name, frame, orientation, size, expected) in cases {
      let screen = SystemOverlayOwnershipPolicy.fullScreenGeometry(
        frame: frame, interfaceOrientation: orientation, portraitSize: size)
      XCTAssertEqual(screen?.windowOnScreen.rect, expected, name)
    }
  }

  func testSpringboardOverlayPolicyProbesPortraitScreenPointsInEveryOrientation() throws {
    let portraitSize = CGSize(width: 400, height: 800)
    let portrait = CGRect(origin: .zero, size: portraitSize)
    let landscape = CGRect(x: 0, y: 0, width: 800, height: 400)
    let cases: [(String, CGRect, Int, [CGPoint])] = [
      ("portrait", portrait, RunnerInterfaceOrientation.portrait, [CGPoint(x: 200, y: 400), CGPoint(x: 200, y: 240)]),
      (
        "upside down", portrait, RunnerInterfaceOrientation.portraitUpsideDown,
        [CGPoint(x: 200, y: 400), CGPoint(x: 200, y: 560)]
      ),
      (
        "landscape left", landscape, RunnerInterfaceOrientation.landscapeLeft,
        [CGPoint(x: 200, y: 400), CGPoint(x: 120, y: 400)]
      ),
      (
        "landscape right", landscape, RunnerInterfaceOrientation.landscapeRight,
        [CGPoint(x: 200, y: 400), CGPoint(x: 280, y: 400)]
      ),
    ]
    for (name, frame, orientation, expected) in cases {
      let screen = try XCTUnwrap(
        SystemOverlayOwnershipPolicy.fullScreenGeometry(
          frame: frame, interfaceOrientation: orientation, portraitSize: portraitSize),
        name)
      var probed: [CGPoint] = []
      XCTAssertTrue(springboardCovers(screen) { probed.append($0); return true }, name)
      XCTAssertEqual(probed, expected, name)
    }
  }

  func testLandscapeSnapshotWithoutAnOrientationStillGetsTheOverlayCheck() throws {
    let portraitSize = CGSize(width: 400, height: 800)
    let landscape = CGRect(x: 0, y: 0, width: 800, height: 400)
    // The query sweep reports its viewport without an orientation.
    let viewport = SnapshotViewportPayload(.reported(box: landscape))
    let frame = try XCTUnwrap(viewport.rect?.cgRect)
    XCTAssertTrue(SystemOverlayOwnershipPolicy.fillsScreen(frame, portraitSize: portraitSize))
    let screen = SystemOverlayOwnershipPolicy.fullScreenGeometry(
      frame: frame, interfaceOrientation: RunnerInterfaceOrientation.landscapeLeft, portraitSize: portraitSize)
    var probed: [CGPoint] = []
    XCTAssertTrue(springboardCovers(screen) { probed.append($0); return true })
    XCTAssertEqual(probed, [CGPoint(x: 200, y: 400), CGPoint(x: 120, y: 400)])

    // A window that leaves part of the screen free is not probed.
    XCTAssertFalse(
      SystemOverlayOwnershipPolicy.fillsScreen(
        CGRect(x: 0, y: 0, width: 400, height: 400), portraitSize: portraitSize))
  }

  func testSpringboardOverlayPolicyAvoidsFalsePositives() {
    let screen = Self.screenGeometry(
      portraitSize: CGSize(width: 400, height: 800), interfaceOrientation: RunnerInterfaceOrientation.portrait)

    // Missing geometry skips probing entirely.
    XCTAssertFalse(springboardCovers(nil) { _ in XCTFail("probed"); return true })

    // Normal visible app: short-circuits on the first probe without extra IPC.
    var probes = 0
    XCTAssertFalse(springboardCovers(screen) { _ in probes += 1; return false })
    XCTAssertEqual(probes, 1)

    // An overlay that covers only one probe must not trigger.
    XCTAssertFalse(springboardCovers(screen) { $0.y > 320 })

    // An explicit SpringBoard target must never trigger the overlay warning.
    XCTAssertFalse(springboardCovers(screen, targetBundleId: "com.apple.springboard", targetProcessId: 55) { _ in true })
  }

  private func springboardCovers(
    _ screen: SurfaceGeometry?,
    targetBundleId: String = "com.example.app",
    targetProcessId: Int = 410,
    owns: (CGPoint) -> Bool
  ) -> Bool {
    SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      screen: screen,
      targetBundleId: targetBundleId,
      targetProcessId: targetProcessId,
      springboardProcessId: 55,
      springboardOwnsPoint: { owns($0.point) }
    )
  }
}
#endif
