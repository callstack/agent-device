import Foundation
import CoreGraphics

/// With no viewport box the cumulative clip has no root, so containment has nothing to violate.
public enum SnapshotPresentationInvariant {
  struct ValidationStats: Equatable {
    let parentClipLookups: Int

    init(parentClipLookups: Int) {
      self.parentClipLookups = parentClipLookups
    }
  }

  public static func validateRegular(
    _ nodes: [SnapshotPresentationNode],
    viewport: SnapshotViewport,
    policy: SnapshotVisibilityFold.Policy
  ) throws {
    _ = try validateRegularWithStats(nodes, viewport: viewport, policy: policy)
  }

  static func validateRegularWithStats(
    _ nodes: [SnapshotPresentationNode],
    viewport: SnapshotViewport,
    policy: SnapshotVisibilityFold.Policy
  ) throws -> ValidationStats {
    var parentClipLookups = 0
    var clipIncludingNodeByIndex: [Int: CGRect?] = [:]
    clipIncludingNodeByIndex.reserveCapacity(nodes.count)
    let rootClip = viewport.rect

    for node in nodes {
      let inheritedClip: CGRect?
      if let parentIndex = node.raw.parentIndex {
        parentClipLookups += 1
        inheritedClip = clipIncludingNodeByIndex[parentIndex] ?? rootClip
      } else {
        inheritedClip = rootClip
      }

      let frame = node.effectiveRect.cgRect
      let ancestorClip: CGRect?
      if policy == .cursorProjected,
        SnapshotVisibilityFold.escapesScrollClip(
          reportedFrame: frame,
          visiblePoint: node.raw.visiblePoint,
          viewport: viewport,
          ancestorClip: inheritedClip
        )
      {
        ancestorClip = rootClip
      } else {
        ancestorClip = inheritedClip
      }

      let clipIncludingNode: CGRect?
      if policy == .cursorProjected,
        SnapshotVisibilityFold.scrollContainerTypeNames.contains(node.raw.type),
        !frame.isNull,
        !frame.isEmpty
      {
        clipIncludingNode = frame
      } else {
        clipIncludingNode = ancestorClip
      }
      clipIncludingNodeByIndex[node.raw.index] = clipIncludingNode

      guard !frame.isNull, !frame.isEmpty else {
        if node.raw.hittable == true {
          throw SnapshotPresentationFailure.regularDegenerateNodeIsActionable(
            index: node.raw.index,
            frame: node.effectiveRect
          )
        }
        continue
      }

      if let clip = ancestorClip, !contains(frame, in: clip) {
        throw SnapshotPresentationFailure.regularNodeOutsideCumulativeClip(
          index: node.raw.index,
          frame: node.effectiveRect,
          clip: SnapshotRect(clip)
        )
      }
    }

    return ValidationStats(parentClipLookups: parentClipLookups)
  }

  private static func contains(_ frame: CGRect, in clip: CGRect) -> Bool {
    guard !clip.isNull, !clip.isEmpty else { return false }
    let tolerance = 0.0001
    return frame.minX >= clip.minX - tolerance
      && frame.minY >= clip.minY - tolerance
      && frame.maxX <= clip.maxX + tolerance
      && frame.maxY <= clip.maxY + tolerance
  }

}
