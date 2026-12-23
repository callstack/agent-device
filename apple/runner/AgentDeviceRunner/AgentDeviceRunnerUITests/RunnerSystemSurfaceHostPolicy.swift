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
}

enum SystemOverlayOwnershipPolicy {
  static let springboardBundleId = "com.apple.springboard"

  /// Probe points along the horizontal center of the oriented screen reference frame, avoiding
  /// top chrome (status bar, Dynamic Island, transient banners) and bottom chrome (home indicator,
  /// software keyboard).
  static func probePoints(in referenceFrame: CGRect) -> [CGPoint] {
    guard !referenceFrame.isNull, !referenceFrame.isEmpty,
      referenceFrame.width > 0, referenceFrame.height > 0
    else { return [] }
    return [
      CGPoint(
        x: referenceFrame.minX + referenceFrame.width * 0.5,
        y: referenceFrame.minY + referenceFrame.height * 0.5
      ),
      CGPoint(
        x: referenceFrame.minX + referenceFrame.width * 0.5,
        y: referenceFrame.minY + referenceFrame.height * 0.3
      ),
    ]
  }

  /// True when an app frame fills the oriented screen reference frame (exact origin and size),
  /// matching the physical-device fallback used when AXRuntime omits the primary application.
  static func appFillsReferenceFrame(_ appFrame: CGRect, referenceFrame: CGRect) -> Bool {
    guard !appFrame.isNull, !appFrame.isEmpty, !referenceFrame.isNull, !referenceFrame.isEmpty else {
      return false
    }
    return appFrame.origin == referenceFrame.origin && appFrame.size == referenceFrame.size
  }

  /// True when SpringBoard owns every central probe point over a full-screen, non-windowed,
  /// non-SpringBoard target in a known interface orientation. Short-circuits on the first miss.
  static func isSpringboardOverlayCoveringTarget(
    referenceFrame: CGRect?,
    isWindowedOrNonPrimary: Bool,
    appFillsReferenceFrame: Bool,
    targetBundleId: String?,
    targetProcessId: Int?,
    springboardProcessId: Int?,
    springboardOwnsPoint: (CGPoint) -> Bool
  ) -> Bool {
    guard !isWindowedOrNonPrimary, appFillsReferenceFrame,
      let referenceFrame,
      let springboardPid = springboardProcessId, springboardPid > 0
    else { return false }
    if targetBundleId == springboardBundleId { return false }
    if let targetPid = targetProcessId, targetPid == springboardPid { return false }
    let points = probePoints(in: referenceFrame)
    guard !points.isEmpty else { return false }
    for point in points where !springboardOwnsPoint(point) {
      return false
    }
    return true
  }
}
