import AgentDeviceSnapshotPresentation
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
    [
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

  /// Whether `frame` fills the sole display, upright or on its side. It needs no orientation read.
  static func fillsScreen(_ frame: CGRect?, portraitSize: CGSize) -> Bool {
    [RunnerInterfaceOrientation.portrait, RunnerInterfaceOrientation.landscapeLeft].contains {
      fullScreenGeometry(frame: frame, interfaceOrientation: $0, portraitSize: portraitSize) != nil
    }
  }

  /// The screen as the app sees it, when `frame` fills the sole display in `interfaceOrientation`;
  /// else nil. In landscape-right XCTest reports the origin as about -3e-14, so each edge may be
  /// off by far less than a pixel.
  static func fullScreenGeometry(
    frame: CGRect?,
    interfaceOrientation: Int,
    portraitSize: CGSize
  ) -> SurfaceGeometry? {
    guard let frame, !frame.isNull, portraitSize.width > 0, portraitSize.height > 0 else { return nil }
    let screen = RunnerTests.screenGeometry(portraitSize: portraitSize, interfaceOrientation: interfaceOrientation)
    let expected = screen.windowOnScreen.rect
    let edges = [
      (frame.minX, expected.minX), (frame.minY, expected.minY),
      (frame.maxX, expected.maxX), (frame.maxY, expected.maxY),
    ]
    return edges.allSatisfy { abs($0 - $1) < 0.01 } ? screen : nil
  }

  /// True when SpringBoard owns every central probe point over a non-SpringBoard target that fills
  /// `screen`. Short-circuits on the first miss.
  static func isSpringboardOverlayCoveringTarget(
    screen: SurfaceGeometry?,
    targetBundleId: String?,
    targetProcessId: Int?,
    springboardProcessId: Int?,
    springboardOwnsPoint: (SurfacePoint<NativeDigitizerSpace>) -> Bool
  ) -> Bool {
    guard let screen,
      let springboardPid = springboardProcessId, springboardPid > 0
    else { return false }
    if targetBundleId == springboardBundleId { return false }
    if let targetPid = targetProcessId, targetPid == springboardPid { return false }
    for point in probePoints(in: screen.windowOnScreen.rect)
    where !springboardOwnsPoint(screen.digitizerPoint(from: SurfacePoint(point))) {
      return false
    }
    return true
  }
}
