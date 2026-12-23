import Foundation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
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

  func testSpringboardOverlayPolicyDetectsFullScreenOverlayAndAvoidsFalsePositives() {
    let portraitSize = CGSize(width: 390, height: 844)
    let portraitFrame = CGRect(origin: .zero, size: portraitSize)
    let landscapeFrame = CGRect(x: 0, y: 0, width: 844, height: 390)
    let appPid = 410
    let sbPid = 55

    // Only a `reported` viewport filling the display at origin produces a reference frame.
    XCTAssertEqual(
      SystemOverlayOwnershipPolicy.reportedFullScreenFrame(
        viewportKind: "reported",
        viewportRect: portraitFrame,
        portraitSize: portraitSize
      ),
      portraitFrame
    )
    XCTAssertEqual(
      SystemOverlayOwnershipPolicy.reportedFullScreenFrame(
        viewportKind: "reported",
        viewportRect: landscapeFrame,
        portraitSize: portraitSize
      ),
      landscapeFrame
    )
    XCTAssertNil(
      SystemOverlayOwnershipPolicy.reportedFullScreenFrame(
        viewportKind: "derived",
        viewportRect: portraitFrame,
        portraitSize: portraitSize
      )
    )
    XCTAssertNil(
      SystemOverlayOwnershipPolicy.reportedFullScreenFrame(
        viewportKind: "missing",
        viewportRect: nil,
        portraitSize: portraitSize
      )
    )
    XCTAssertNil(
      SystemOverlayOwnershipPolicy.reportedFullScreenFrame(
        viewportKind: "reported",
        viewportRect: CGRect(x: 40, y: 40, width: 600, height: 800),
        portraitSize: CGSize(width: 1024, height: 1366)
      )
    )

    // Portrait full-screen overlay probes exact center and upper-center points.
    var probedPoints: [CGPoint] = []
    let coveredPortrait = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      referenceFrame: portraitFrame,
      targetBundleId: "com.example.app",
      targetProcessId: appPid,
      springboardProcessId: sbPid
    ) { point in
      probedPoints.append(point)
      return true
    }
    XCTAssertTrue(coveredPortrait)
    XCTAssertEqual(probedPoints, [CGPoint(x: 195, y: 422), CGPoint(x: 195, y: 253.2)])

    // Landscape uses the reported oriented frame so both probes stay on screen.
    probedPoints.removeAll()
    let coveredLandscape = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      referenceFrame: landscapeFrame,
      targetBundleId: "com.example.app",
      targetProcessId: appPid,
      springboardProcessId: sbPid
    ) { point in
      probedPoints.append(point)
      return true
    }
    XCTAssertTrue(coveredLandscape)
    XCTAssertEqual(probedPoints, [CGPoint(x: 422, y: 195), CGPoint(x: 422, y: 117)])

    // Missing reference frame skips probing entirely.
    probedPoints.removeAll()
    let missingFrame = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      referenceFrame: nil,
      targetBundleId: "com.example.app",
      targetProcessId: appPid,
      springboardProcessId: sbPid
    ) { point in
      probedPoints.append(point)
      return true
    }
    XCTAssertFalse(missingFrame)
    XCTAssertTrue(probedPoints.isEmpty)

    // Normal visible app: short-circuits on the first probe without extra IPC.
    probedPoints.removeAll()
    let normal = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      referenceFrame: portraitFrame,
      targetBundleId: "com.example.app",
      targetProcessId: appPid,
      springboardProcessId: sbPid
    ) { point in
      probedPoints.append(point)
      return false
    }
    XCTAssertFalse(normal)
    XCTAssertEqual(probedPoints.count, 1)

    // Partial overlay covering only center or only upper band must not trigger.
    let partial = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      referenceFrame: portraitFrame,
      targetBundleId: "com.example.app",
      targetProcessId: appPid,
      springboardProcessId: sbPid
    ) { point in
      point.y > portraitFrame.height * 0.4
    }
    XCTAssertFalse(partial)

    // Explicit SpringBoard target must never trigger the overlay warning.
    let explicitSpringboard = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      referenceFrame: portraitFrame,
      targetBundleId: "com.apple.springboard",
      targetProcessId: sbPid,
      springboardProcessId: sbPid
    ) { _ in true }
    XCTAssertFalse(explicitSpringboard)
  }
}
#endif
