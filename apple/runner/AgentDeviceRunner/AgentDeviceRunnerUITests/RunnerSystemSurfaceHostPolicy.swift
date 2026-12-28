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
  case inAppPurchase = "in-app-purchase"
}

struct SystemSurfaceHost: Equatable {
  let bundleId: String
  let kind: SystemSurfaceHostKind
}

enum SystemSurfaceHostRegistry {
  static let hosts: [SystemSurfaceHost] = [
    SystemSurfaceHost(bundleId: "com.apple.SafariViewService", kind: .webAuth),
    SystemSurfaceHost(bundleId: "com.apple.PassbookUIService", kind: .payment),
    SystemSurfaceHost(bundleId: "com.apple.ios.StoreKitUIService", kind: .inAppPurchase),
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

  /// Returns the screen reference frame when the finished capture already carries a `reported`
  /// viewport that fills the sole display at origin in either portrait or landscape orientation.
  /// Avoids any extra live `app.frame` or orientation read after capture.
  static func reportedFullScreenFrame(
    viewportKind: String?,
    viewportRect: CGRect?,
    portraitSize: CGSize
  ) -> CGRect? {
    guard viewportKind == "reported",
      let frame = viewportRect,
      !frame.isNull,
      !frame.isEmpty,
      portraitSize.width > 0,
      portraitSize.height > 0,
      frame.origin == .zero,
      frame.size == portraitSize
        || frame.size == CGSize(width: portraitSize.height, height: portraitSize.width)
    else { return nil }
    return frame
  }

  /// True when SpringBoard owns every central probe point over a non-SpringBoard target inside a
  /// proven full-screen `reported` viewport. Short-circuits on the first miss.
  static func isSpringboardOverlayCoveringTarget(
    referenceFrame: CGRect?,
    targetBundleId: String?,
    targetProcessId: Int?,
    springboardProcessId: Int?,
    springboardOwnsPoint: (CGPoint) -> Bool
  ) -> Bool {
    guard let referenceFrame,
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
