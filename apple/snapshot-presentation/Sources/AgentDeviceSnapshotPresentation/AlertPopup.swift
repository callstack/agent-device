import CoreGraphics
import Foundation

/// A popup as one snapshot of its window reports it: its title, its actions and the presentation a
/// later read is compared with.
public struct AlertPopup: Equatable {
  public let title: String
  /// The controls on screen in the window, in tree order. A control that surfaces twice counts once.
  public let actions: [AlertSurfaceNode]
  public let presentation: AlertSurfacePresentation

  /// XCTest leaves the screens behind a modal one out of a snapshot. A dialog in front of a popup can
  /// have no dismiss region of its own, and then the window reads as that dialog.
  public init(window: AlertSurfaceNode) {
    let surface = AlertSurface.candidates(in: window, source: .dismissPopup, viewport: window.frame).first ?? window
    var nodes: [AlertSurfaceNode] = []
    func collect(_ node: AlertSurfaceNode) {
      nodes.append(node)
      node.children.forEach(collect)
    }
    surface.children.forEach(collect)

    var seen = Set<String>()
    actions = nodes.filter { node in
      AlertSurface.actionableTypes.contains(node.type) && AlertSurface.isPlaced(node.frame, in: window.frame)
        && seen.insert("\(node.type)-\(AlertButtonAcquisition.dedupKey(frame: node.frame, label: node.label))").inserted
    }
    presentation = AlertSurface.presentation(of: surface)

    let buttonLabels = Set(actions.map { $0.trimmedLabel.lowercased() })
    func firstText(_ nodes: [AlertSurfaceNode]) -> String? {
      nodes.first { AlertSurface.isTitleText($0.trimmedLabel, type: $0.type, buttonLabels: buttonLabels) }?.trimmedLabel
    }
    let own = surface.trimmedLabel
    title = firstText(nodes.filter { $0.type == "StaticText" })
      ?? (own.isEmpty || AlertSurface.isChromeLabel(own) ? firstText(nodes) : own)
      ?? "Alert"
  }
}

extension AlertSurfaceNode {
  public var trimmedLabel: String { label.trimmingCharacters(in: .whitespacesAndNewlines) }
}
