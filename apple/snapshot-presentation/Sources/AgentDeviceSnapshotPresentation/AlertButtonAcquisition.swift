import CoreGraphics
import Foundation

/// One button as a single snapshot read of an alert reports it: the raw label the host
/// publishes, the frame the button presents at, and whether it is enabled. The type filter to
/// buttons happens before the report, so every report is a button.
public struct AlertButtonReport: Equatable {
  public let label: String
  public let frame: CGRect
  public let isEnabled: Bool

  public init(label: String, frame: CGRect, isEnabled: Bool) {
    self.label = label
    self.frame = frame
    self.isEnabled = isEnabled
  }
}

/// The labeled accept/dismiss acquisition's rules over one reported-button read (#5793).
///
/// Acquisition reads an alert's buttons once: every button's label, frame and enabled state
/// arrives as one report, and these rules are the whole of what the report answers. A rule here
/// receives the reports as an argument and holds no read of its own, so no rule can spend
/// another host round trip per button — the fan-out that outlasted the command's budget on a
/// busy phone is structurally unreachable from this module.
public enum AlertButtonAcquisition {
  /// The enabled buttons of one report, in the read's order. A button that is not enabled is
  /// excluded. The same control can surface twice in one read, so entries with the same frame
  /// and raw label count once. A label shared with another enabled button at another frame keeps
  /// its own entry: that duplicate is what makes the label ambiguous.
  public static func enabledButtons(from reports: [AlertButtonReport]) -> [AlertButtonReport] {
    var seen = Set<String>()
    return reports.filter { report in
      report.isEnabled && seen.insert(dedupKey(frame: report.frame, label: report.label)).inserted
    }
  }

  /// The identity a reported button deduplicates on: its frame and its raw label — the same
  /// identity the live candidate read deduplicates on, so both reads answer the same buttons.
  public static func dedupKey(frame: CGRect, label: String) -> String {
    "\(frame.origin.x)-\(frame.origin.y)-\(frame.size.width)-\(frame.size.height)-\(label)"
  }
}