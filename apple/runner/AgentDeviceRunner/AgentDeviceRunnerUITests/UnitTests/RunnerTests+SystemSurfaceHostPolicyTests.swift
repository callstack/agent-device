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
    let screen = CGSize(width: 390, height: 844)
    let appPid = 410
    let sbPid = 55

    // Full-screen SpringBoard overlay owns both central probes.
    var probedPoints: [CGPoint] = []
    let covered = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      screenSize: screen,
      targetBundleId: "com.example.app",
      targetProcessId: appPid,
      springboardProcessId: sbPid
    ) { point in
      probedPoints.append(point)
      return sbPid
    }
    XCTAssertTrue(covered)
    XCTAssertEqual(
      probedPoints,
      [
        CGPoint(x: screen.width * 0.5, y: screen.height * 0.5),
        CGPoint(x: screen.width * 0.5, y: screen.height * 0.3),
      ]
    )

    // Normal visible app: short-circuits on the first probe without extra IPC.
    probedPoints.removeAll()
    let normal = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      screenSize: screen,
      targetBundleId: "com.example.app",
      targetProcessId: appPid,
      springboardProcessId: sbPid
    ) { point in
      probedPoints.append(point)
      return appPid
    }
    XCTAssertFalse(normal)
    XCTAssertEqual(probedPoints.count, 1)

    // Partial overlay covering only center or only upper band must not trigger.
    let partial = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      screenSize: screen,
      targetBundleId: "com.example.app",
      targetProcessId: appPid,
      springboardProcessId: sbPid
    ) { point in
      point.y > screen.height * 0.4 ? sbPid : appPid
    }
    XCTAssertFalse(partial)

    // Explicit SpringBoard target must never self-substitute.
    let explicitSpringboard = SystemOverlayOwnershipPolicy.isSpringboardOverlayCoveringTarget(
      screenSize: screen,
      targetBundleId: "com.apple.springboard",
      targetProcessId: sbPid,
      springboardProcessId: sbPid
    ) { _ in sbPid }
    XCTAssertFalse(explicitSpringboard)
  }
}
#endif
