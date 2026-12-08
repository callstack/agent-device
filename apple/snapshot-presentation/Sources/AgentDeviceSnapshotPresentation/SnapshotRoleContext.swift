import Foundation

/// The control that owns a tab item, carried as acquisition evidence for the host's role
/// classifier (#3531). Raw values match the host's `SnapshotTabOwner`.
public enum SnapshotTabOwner: String, Codable, Equatable {
  case tabBar = "tab-bar"
  case segmentedControl = "segmented-control"
}

/// Structural role evidence that scoping and interactive projection can remove from the tree.
public struct SnapshotRoleContext: Codable, Equatable {
  public let tabOwner: SnapshotTabOwner?

  public init(tabOwner: SnapshotTabOwner?) {
    self.tabOwner = tabOwner
  }
}

/// Mirrors the host's `annotateIosTabOwnership`: a `Button` whose ancestry reaches a `TabBar` or
/// `SegmentedControl` through only `Other`/`Group` wrappers is a tab. Any other ancestor, a missing
/// parent, or a parent cycle ends the walk without an owner.
enum SnapshotTabOwnership {
  private static let owners: [String: SnapshotTabOwner] = [
    "tabbar": .tabBar,
    "segmentedcontrol": .segmentedControl,
  ]
  private static let structuralWrappers: Set<String> = ["other", "group"]

  static func annotate(_ nodes: [RawAXNode]) -> [RawAXNode] {
    let byIndex = Dictionary(nodes.map { ($0.index, $0) }, uniquingKeysWith: { _, last in last })
    return nodes.map { captured in
      guard let owner = tabOwner(of: captured, byIndex: byIndex) else { return captured }
      var node = captured
      node.roleContext = SnapshotRoleContext(tabOwner: owner)
      return node
    }
  }

  private static func tabOwner(of node: RawAXNode, byIndex: [Int: RawAXNode]) -> SnapshotTabOwner? {
    guard elementKey(node.type) == "button" else { return nil }
    var visited: Set<Int> = [node.index]
    var parentIndex = node.parentIndex
    while let index = parentIndex, visited.insert(index).inserted {
      guard let parent = byIndex[index] else { return nil }
      let key = elementKey(parent.type)
      if let owner = owners[key] { return owner }
      guard structuralWrappers.contains(key) else { return nil }
      parentIndex = parent.parentIndex
    }
    return nil
  }

  private static func elementKey(_ type: String) -> String {
    type.trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "XCUIElementType", with: "", options: .caseInsensitive)
      .lowercased()
  }
}
