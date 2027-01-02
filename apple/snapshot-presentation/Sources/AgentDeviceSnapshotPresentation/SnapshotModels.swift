import Foundation
import CoreGraphics

public struct SnapshotRect: Codable, Equatable {
  public let x: Double
  public let y: Double
  public let width: Double
  public let height: Double

  public init(x: Double, y: Double, width: Double, height: Double) {
    self.x = x
    self.y = y
    self.width = width
    self.height = height
  }

  public var cgRect: CGRect {
    CGRect(x: x, y: y, width: width, height: height)
  }

  public init(_ rect: CGRect) {
    self.init(
      x: Double(rect.origin.x),
      y: Double(rect.origin.y),
      width: Double(rect.size.width),
      height: Double(rect.size.height)
    )
  }
}

public struct RawAXNode: Equatable {
  public private(set) var index: Int
  public let type: String
  public let label: String?
  public let identifier: String?
  public let value: String?
  /// The text a text field shows while empty (`placeholderValue`); `nil` for every other node.
  public let placeholder: String?
  public var rect: SnapshotRect
  public let enabled: Bool
  public internal(set) var focused: Bool?
  public let selected: Bool?
  /// Geometric actionability; `nil` when the capture has no viewport box to decide it against.
  public var hittable: Bool?
  public private(set) var depth: Int
  public private(set) var parentIndex: Int?
  public private(set) var hiddenContentAbove: Bool?
  public private(set) var hiddenContentBelow: Bool?
  /// Tap-surface membership retained when presentation removes the keyboard host.
  public var keyboardOwned: Bool?
  /// Tab ownership retained when scoping removes the owning control (#3531).
  public var roleContext: SnapshotRoleContext?
  public var actions: [String]?
  public var isRemote: Bool

  public init(
    index: Int,
    type: String,
    label: String?,
    identifier: String?,
    value: String?,
    placeholder: String? = nil,
    rect: SnapshotRect,
    enabled: Bool,
    focused: Bool?,
    selected: Bool?,
    hittable: Bool?,
    depth: Int,
    parentIndex: Int?,
    hiddenContentAbove: Bool?,
    hiddenContentBelow: Bool?,
    actions: [String]? = nil,
    isRemote: Bool = false
  ) {
    self.index = index
    self.type = type
    self.label = label
    self.identifier = identifier
    self.value = value
    self.placeholder = placeholder
    self.rect = rect
    self.enabled = enabled
    self.focused = focused
    self.selected = selected
    self.hittable = hittable
    self.depth = depth
    self.parentIndex = parentIndex
    self.hiddenContentAbove = hiddenContentAbove
    self.hiddenContentBelow = hiddenContentBelow
    self.actions = actions
    self.isRemote = isRemote
  }

  func replacing(rect: SnapshotRect, hittable: Bool?) -> RawAXNode {
    var updated = self
    updated.rect = rect
    updated.hittable = hittable
    return updated
  }

  public func reindexed(index: Int, depth: Int, parentIndex: Int?) -> RawAXNode {
    var updated = self
    updated.index = index
    updated.depth = depth
    updated.parentIndex = parentIndex
    return updated
  }

  func addingHiddenContentHints(above: Bool, below: Bool) -> RawAXNode {
    var updated = self
    updated.hiddenContentAbove = hiddenContentAbove == true || above ? true : nil
    updated.hiddenContentBelow = hiddenContentBelow == true || below ? true : nil
    return updated
  }

  public var hasSemanticContent: Bool {
    [label, identifier, value].contains {
      !($0?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }
  }
}

public struct CaptureHint: Equatable {
  public enum Projection: String {
    case regular
    case raw
  }

  public let projection: Projection
  public let depth: Int?
  public let regularPresentedDepth: Int?
  public let interactiveOnly: Bool
  public let customActions: Bool

  public init(
    projection: Projection,
    depth: Int?,
    regularPresentedDepth: Int?,
    interactiveOnly: Bool,
    customActions: Bool
  ) {
    self.projection = projection
    self.depth = depth
    self.regularPresentedDepth = regularPresentedDepth
    self.interactiveOnly = interactiveOnly
    self.customActions = customActions
  }

  public var rawTraversalDepth: Int? {
    projection == .raw ? depth : nil
  }

  public var isRaw: Bool {
    projection == .raw
  }
}

public struct PresentationOptions: Equatable {
  public let interactiveOnly: Bool
  public let depth: Int?
  public let scope: String?
  public let raw: Bool
  public var preferredBackend: String?
  public var customActions: Bool

  public init(
    interactiveOnly: Bool,
    depth: Int?,
    scope: String?,
    raw: Bool,
    preferredBackend: String? = nil,
    customActions: Bool = false
  ) {
    self.interactiveOnly = interactiveOnly
    self.depth = depth
    self.scope = scope
    self.raw = raw
    self.preferredBackend = preferredBackend
    self.customActions = customActions
  }
}

/// What a capture knows about the viewport hosting its tree: the three cases of the host's
/// `IosViewportEvidence` (#2891). No rectangle stands for "unknown".
public enum SnapshotViewport: Equatable {
  /// A box that was checked on the way in. The initializer is the only gate: no caller, inside this
  /// package or outside it, holds a `Box` whose rectangle `SnapshotGeometry.isPositiveFinite`
  /// refuses, so a `.reported` case never needs re-checking what it was handed.
  public struct Box: Equatable {
    public let rect: CGRect

    init?(checked rect: CGRect) {
      guard SnapshotGeometry.isPositiveFinite(rect) else { return nil }
      self.rect = rect
    }
  }

  /// The platform's box for the app's surface, with the interface orientation read in the same hop.
  /// Only this case can anchor a rotation (#2612).
  case reported(Box, interfaceOrientation: Int)
  /// A box the capture inferred from its own root element. It clips and contains, and carries no
  /// orientation, so it cannot anchor a rotation.
  case derived(Box)
  case missing(reason: MissingReason)

  public enum MissingReason: Equatable {
    /// The read was skipped or raised.
    case notProvided
    /// The box read is one `SnapshotGeometry.isPositiveFinite` refuses.
    case invalid
  }

  public var rect: CGRect? {
    switch self {
    case .reported(let box, _), .derived(let box):
      return box.rect
    case .missing:
      return nil
    }
  }

  public static func reported(
    box: CGRect,
    interfaceOrientation: Int = RunnerInterfaceOrientation.unknown
  ) -> SnapshotViewport {
    guard let checked = Box(checked: box) else { return .missing(reason: .invalid) }
    return .reported(checked, interfaceOrientation: interfaceOrientation)
  }

  public static func derived(box: CGRect) -> SnapshotViewport {
    guard let checked = Box(checked: box) else { return .missing(reason: .invalid) }
    return .derived(checked)
  }
}

/// Every node a walk visited, under its real parent, and where each acquired node sits in it.
public struct SnapshotReportedTree {
  public private(set) var nodes: [RawAXNode] = []
  private(set) var acquiredPositions: [Int] = []

  public init() {}

  public mutating func append(_ node: RawAXNode, parentIndex: Int?, acquired: Bool) -> Int {
    let index = nodes.count
    nodes.append(node.reindexed(index: index, depth: node.depth, parentIndex: parentIndex))
    if acquired { acquiredPositions.append(index) }
    return index
  }
}

public struct SnapshotAcquisition {
  public let hint: CaptureHint
  public var nodes: [RawAXNode]
  public let truncated: Bool
  public let effectiveDepth: Int?
  public var customActions: SnapshotCustomActionCoverage?
  public let viewport: SnapshotViewport
  /// Set by a walk that drops duplicates; nil when `nodes` keeps every real parent.
  let reportedTree: SnapshotReportedTree?

  public init(
    hint: CaptureHint,
    nodes: [RawAXNode],
    truncated: Bool,
    effectiveDepth: Int?,
    customActions: SnapshotCustomActionCoverage? = nil,
    viewport: SnapshotViewport,
    reportedTree: SnapshotReportedTree? = nil
  ) {
    self.hint = hint
    self.reportedTree = reportedTree
    // Acquisition precedes scoping and interactive projection, which can remove these hosts.
    var keyboardSurfaceIndexes = Set<Int>()
    self.nodes = nodes.map { captured in
      var node = captured
      if SnapshotKeyboardSurface.isKeyboardOrKey(type: node.type)
        || SnapshotKeyboardSurface.isInputAssistant(type: node.type, identifier: node.identifier)
        || node.parentIndex.map({ keyboardSurfaceIndexes.contains($0) }) == true {
        keyboardSurfaceIndexes.insert(node.index)
        node.keyboardOwned = true
      }
      return node
    }
    self.nodes = SnapshotTabOwnership.annotate(self.nodes)
    self.truncated = truncated
    self.effectiveDepth = effectiveDepth
    self.customActions = customActions
    self.viewport = viewport
  }

  /// Spaces resolve against real parents, so a dropped duplicate still places the nodes below it (#6112).
  public func normalized() -> SnapshotAcquisition {
    let placed = SnapshotGeometrySpace.normalized(nodes: reportedTree?.nodes ?? nodes, viewport: viewport)
    guard let reportedTree else { return replacingNodes(placed) }
    return replacingNodes(zip(nodes, reportedTree.acquiredPositions).map { node, position in
      node.replacing(rect: placed[position].rect, hittable: placed[position].hittable)
    })
  }

  public func replacingNodes(_ nodes: [RawAXNode]) -> SnapshotAcquisition {
    var updated = self
    updated.nodes = nodes
    return updated
  }
}

public struct SnapshotCustomActionCoverage: Codable, Equatable {
  public let read: Int
  public let candidates: Int
  public let truncated: Int
  public let blocked: Bool

  public init(read: Int, candidates: Int, truncated: Int, blocked: Bool) {
    self.read = read
    self.candidates = candidates
    self.truncated = truncated
    self.blocked = blocked
  }
}

public struct SnapshotPresentationNode {
  public let raw: RawAXNode
  public let effectiveRect: SnapshotRect

  public init(raw: RawAXNode, effectiveRect: SnapshotRect) {
    self.raw = raw
    self.effectiveRect = effectiveRect
  }

  public static func reported(_ raw: RawAXNode) -> Self {
    Self(raw: raw, effectiveRect: raw.rect)
  }
}

public struct PresentedNode: Codable, Equatable {
  public let index: Int
  public let type: String
  public let label: String?
  public let identifier: String?
  public let value: String?
  public let placeholder: String?
  public let rect: SnapshotRect
  public let enabled: Bool
  public let focused: Bool?
  public let selected: Bool?
  public let hittable: Bool?
  public let depth: Int
  public let parentIndex: Int?
  public let hiddenContentAbove: Bool?
  public let hiddenContentBelow: Bool?
  public let keyboardOwned: Bool?
  public let roleContext: SnapshotRoleContext?
  public let actions: [String]?

  internal init(
    presenting raw: RawAXNode,
    rect: SnapshotRect? = nil,
    index: Int? = nil,
    depth: Int? = nil,
    parentIndex: Int?? = nil
  ) {
    self.index = index ?? raw.index
    self.type = raw.type
    self.label = raw.label
    self.identifier = raw.identifier
    self.value = raw.value
    self.placeholder = raw.placeholder
    self.rect = rect ?? raw.rect
    self.enabled = raw.enabled
    self.focused = raw.focused
    self.selected = raw.selected
    self.hittable = raw.hittable
    self.depth = depth ?? raw.depth
    self.parentIndex = parentIndex ?? raw.parentIndex
    self.hiddenContentAbove = raw.hiddenContentAbove
    self.hiddenContentBelow = raw.hiddenContentBelow
    self.keyboardOwned = raw.keyboardOwned
    self.roleContext = raw.roleContext
    self.actions = raw.actions
  }

  internal init(presenting node: SnapshotPresentationNode) {
    self.init(presenting: node.raw, rect: node.effectiveRect)
  }
}

public struct SnapshotQualityNote: Codable, Equatable {
  public enum Code: String, Codable {
    case regularGeometryClipped = "regular-geometry-clipped"
  }

  public let code: Code
  public let clippedNodeCount: Int
  public let droppedNodeCount: Int

  init(clippedNodeCount: Int, droppedNodeCount: Int) {
    self.code = .regularGeometryClipped
    self.clippedNodeCount = clippedNodeCount
    self.droppedNodeCount = droppedNodeCount
  }
}

public struct SnapshotPresentationResult {
  public let nodes: [PresentedNode]
  public let truncated: Bool
  public let effectiveDepth: Int?
  public let customActions: SnapshotCustomActionCoverage?
  public let qualityNotes: [SnapshotQualityNote]
  public let qualityNodes: [PresentedNode]?

  public init(
    nodes: [PresentedNode],
    truncated: Bool,
    effectiveDepth: Int?,
    customActions: SnapshotCustomActionCoverage?,
    qualityNodes: [PresentedNode]?,
    qualityNotes: [SnapshotQualityNote] = []
  ) {
    self.nodes = nodes
    self.truncated = truncated
    self.effectiveDepth = effectiveDepth
    self.customActions = customActions
    self.qualityNodes = qualityNodes
    self.qualityNotes = qualityNotes
  }
}
