import CoreGraphics
import Foundation

/// A popup as one snapshot of its window reports it: its title, its actions and the presentation a
/// later read is compared with.
public struct AlertPopup: Equatable {
  public let title: String
  /// The controls on screen in the window and in the scroll containers that clip them, in tree order. A
  /// control that surfaces twice counts once. Each comes without its children, so an icon that moves in
  /// one does not change the popup.
  public let actions: [AlertSurfaceNode]
  public let presentation: AlertSurfacePresentation

  /// XCTest leaves the screens behind a modal one out of a snapshot. A dialog in front of a popup can
  /// have no dismiss region of its own, and then the window reads as that dialog.
  public init(window: AlertSurfaceNode) {
    let surface = AlertSurface.candidates(in: window, source: .dismissPopup, viewport: window.frame).first ?? window
    var nodes: [AlertSurfaceNode] = []
    var actions: [AlertSurfaceNode] = []
    var buttonLabels = Set<String>()
    func collect(_ node: AlertSurfaceNode, in box: CGRect) {
      nodes.append(node)
      if AlertSurface.actionableTypes.contains(node.type) {
        buttonLabels.insert(node.trimmedLabel.lowercased())
        let isListed = actions.contains { ($0.type, $0.label, $0.frame) == (node.type, node.label, node.frame) }
        if !isListed, AlertSurface.isPlaced(node.frame, in: box) {
          actions.append(AlertSurfaceNode(
            type: node.type, identifier: node.identifier, label: node.label, frame: node.frame,
            isEnabled: node.isEnabled, children: []
          ))
        }
      }
      let clips = SnapshotVisibilityFold.scrollContainerTypeNames.contains(node.type)
      node.children.forEach { collect($0, in: clips ? box.intersection(node.frame) : box) }
    }
    surface.children.forEach { collect($0, in: window.frame) }
    self.actions = actions
    presentation = AlertSurface.presentation(of: surface)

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
