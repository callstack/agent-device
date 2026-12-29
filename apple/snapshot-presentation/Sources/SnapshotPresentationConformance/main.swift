import AgentDeviceSnapshotPresentation
import CoreGraphics
import Foundation

private struct ConformanceInput: Decodable {
  struct Node: Decodable {
    let index: Int
    let type: String
    let label: String?
    let identifier: String?
    let value: String?
    let rect: SnapshotRect
    let enabled: Bool
    let focused: Bool?
    let selected: Bool?
    let hittable: Bool
    let depth: Int
    let parentIndex: Int?
    let hiddenContentAbove: Bool?
    let hiddenContentBelow: Bool?
    let visiblePoint: SnapshotPoint?
  }

  let name: String
  let projection: String
  let interactiveOnly: Bool
  let depth: Int?
  let scope: String?
  let foldPolicy: String
  let regularTreePolicy: RegularSnapshotTree.Policy?
  let viewport: SnapshotRect
  let nodes: [Node]
}

private struct BatchInput: Decodable {
  let cases: [ConformanceInput]
}

private struct ConformanceError: Encodable {
  let code: String
  let reason: String
  let message: String
}

private struct ConformanceOutput: Encodable {
  let name: String
  let outcome: String
  let nodes: [PresentedNode]
  let qualityNodes: [PresentedNode]?
  let error: ConformanceError?
}

private struct BatchOutput: Encodable {
  let cases: [ConformanceOutput]
}

private func acquisition(for input: ConformanceInput) -> SnapshotAcquisition {
  let inputOptions = options(for: input)
  let rawNodes = input.nodes.map { node in
    RawAXNode(
      index: node.index,
      type: node.type,
      label: node.label,
      identifier: node.identifier,
      value: node.value,
      rect: node.rect,
      enabled: node.enabled,
      focused: node.focused,
      selected: node.selected,
      hittable: node.hittable,
      depth: node.depth,
      parentIndex: node.parentIndex,
      hiddenContentAbove: node.hiddenContentAbove,
      hiddenContentBelow: node.hiddenContentBelow,
      visiblePoint: node.visiblePoint
    )
  }
  let hint = SnapshotPresentation.captureHint(for: inputOptions)
  let nodes = hint.isRaw ? rawNodes : input.regularTreePolicy.map { regularTreeNodes(rawNodes, policy: $0) } ?? rawNodes
  return SnapshotAcquisition(
    hint: hint,
    nodes: nodes,
    truncated: false,
    effectiveDepth: nil,
    // The host engine refuses to fold without a viewport, so the differential always reports one.
    viewport: .reported(box: input.viewport.cgRect)
  )
}

private func regularTreeNodes(_ rawNodes: [RawAXNode], policy: RegularSnapshotTree.Policy) -> [RawAXNode] {
  var tree = RegularSnapshotTree(policy: policy)
  var retained: [RawAXNode] = []
  var childParents: [Int: Int] = [:]
  for raw in rawNodes {
    let parentIndex = raw.parentIndex.flatMap { childParents[$0] }
    let node = raw.reindexed(index: retained.count, depth: raw.depth, parentIndex: parentIndex)
    if raw.parentIndex == nil {
      retained.append(node)
      childParents[raw.index] = node.index
    } else {
      let included = tree.append(node, elementType: node.type, to: &retained)
      childParents[raw.index] = included ? node.index : parentIndex
    }
  }
  return retained
}

private func options(for input: ConformanceInput) -> PresentationOptions {
  PresentationOptions(
    interactiveOnly: input.interactiveOnly,
    depth: input.depth,
    scope: input.scope,
    raw: input.projection == CaptureHint.Projection.raw.rawValue
  )
}

private func present(_ input: ConformanceInput) -> ConformanceOutput {
  do {
    let inputAcquisition = acquisition(for: input)
    let inputOptions = options(for: input)
    let result: SnapshotPresentationResult
    if input.projection == CaptureHint.Projection.raw.rawValue {
      result = SnapshotPresentation.presentRaw(inputAcquisition, options: inputOptions)
    } else {
      let policy: SnapshotVisibilityFold.Policy = input.foldPolicy == "plain-viewport"
        ? .plainViewport
        : .cursorProjected
      result = try SnapshotPresentation.presentRegular(
        inputAcquisition,
        options: inputOptions,
        policy: policy
      )
    }
    return ConformanceOutput(name: input.name, outcome: "success", nodes: result.nodes, qualityNodes: result.qualityNodes, error: nil)
  } catch let failure as SnapshotPresentationFailure {
    return ConformanceOutput(
      name: input.name,
      outcome: "failure",
      nodes: [],
      qualityNodes: nil,
      error: ConformanceError(
        code: failure.code,
        reason: reason(for: failure),
        message: failure.message
      )
    )
  } catch {
    return ConformanceOutput(
      name: input.name,
      outcome: "failure",
      nodes: [],
      qualityNodes: nil,
      error: ConformanceError(
        code: "IOS_SNAPSHOT_PRESENTATION_FAILED",
        reason: "unexpected",
        message: String(describing: error)
      )
    )
  }
}

private func reason(for failure: SnapshotPresentationFailure) -> String {
  switch failure {
  case .regularNodeOutsideCumulativeClip:
    return "regular-node-outside-cumulative-clip"
  case .regularDegenerateNodeIsActionable:
    return "regular-degenerate-actionable-node"
  }
}

if CommandLine.arguments.dropFirst().first == "print-alert-surface" {
  do {
    try printAlertSurface(Array(CommandLine.arguments.dropFirst(2)))
  } catch {
    FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
    exit(1)
  }
} else {
  let input = try JSONDecoder().decode(
    BatchInput.self,
    from: FileHandle.standardInput.readDataToEndOfFile()
  )
  let output = try JSONEncoder().encode(
    BatchOutput(cases: input.cases.map(present))
  )
  FileHandle.standardOutput.write(output)
  FileHandle.standardOutput.write(Data([0x0a]))
}
