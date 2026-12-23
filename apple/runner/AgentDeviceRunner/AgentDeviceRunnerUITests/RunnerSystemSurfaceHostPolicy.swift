import CoreGraphics
import Foundation

// iOS out-of-process system surfaces observed and driven IN PLACE, never activated: activating such
// a host cancels what it presents (issue #2438; rationale in docs/adr/0004). Membership and each
// host's rationale live in the golden fixture contracts/fixtures/ios-system-surface-hosts.json,
// mirrored by the TS twin packages/contracts/src/ios-system-surface.ts; drift fails on either side
// without a simulator.
enum SystemSurfaceHostKind: String {
  case webAuth = "web-auth"
  case payment = "payment"
  case systemOverlay = "system-overlay"
}

struct SystemSurfaceHost: Equatable {
  let bundleId: String
  let kind: SystemSurfaceHostKind
}

enum SystemSurfaceHostRegistry {
  static let hosts: [SystemSurfaceHost] = [
    SystemSurfaceHost(bundleId: "com.apple.SafariViewService", kind: .webAuth),
    SystemSurfaceHost(bundleId: "com.apple.PassbookUIService", kind: .payment),
  ]

  /// Provenance stamped when a full-screen SpringBoard overlay (Control Center, Notification Center,
  /// system restriction/shield surface, or full-screen remote alert) covers the session app. Not a
  /// member of `hosts` because SpringBoard is always running and must never match `state == .runningForeground`.
  static let springboardOverlay = SystemSurfaceHost(
    bundleId: "com.apple.springboard",
    kind: .systemOverlay
  )
}

enum SystemOverlayOwnershipPolicy {
  /// Probe points along the horizontal center that avoid top chrome (status bar, Dynamic Island,
  /// transient banners) and bottom chrome (home indicator, software keyboard).
  static func probePoints(in screenSize: CGSize) -> [CGPoint] {
    guard screenSize.width > 0, screenSize.height > 0 else { return [] }
    return [
      CGPoint(x: screenSize.width * 0.5, y: screenSize.height * 0.5),
      CGPoint(x: screenSize.width * 0.5, y: screenSize.height * 0.3),
    ]
  }

  /// True when SpringBoard owns every central probe point over a non-SpringBoard target, proving a
  /// full-screen system overlay covers the session app. Short-circuits on the first mismatch.
  static func isSpringboardOverlayCoveringTarget(
    screenSize: CGSize,
    targetBundleId: String?,
    targetProcessId: Int?,
    springboardProcessId: Int?,
    ownerAtPoint: (CGPoint) -> Int
  ) -> Bool {
    guard let springboardPid = springboardProcessId, springboardPid > 0 else { return false }
    if targetBundleId == SystemSurfaceHostRegistry.springboardOverlay.bundleId { return false }
    if let targetPid = targetProcessId, targetPid == springboardPid { return false }
    let points = probePoints(in: screenSize)
    guard !points.isEmpty else { return false }
    for point in points where ownerAtPoint(point) != springboardPid {
      return false
    }
    return true
  }
}
