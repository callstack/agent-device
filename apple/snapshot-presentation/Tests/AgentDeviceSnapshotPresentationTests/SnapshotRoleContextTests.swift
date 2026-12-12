import AgentDeviceSnapshotPresentation
import CoreGraphics
import XCTest

/// #3531: the runner's tab-ownership classifier against the same golden table the host classifier
/// reads (`contracts/fixtures/snapshot-role-vocabulary.json`). Only the structural acquisition fact
/// is mirrored here; canonical role resolution stays in the host.
private struct RoleGolden: Decodable {
  struct Node: Decodable {
    let index: Int
    let type: String
    let label: String?
    let parentIndex: Int?
  }

  struct Scoped: Decodable {
    let scope: String
    let expectedTabOwners: [String?]
  }

  struct Case: Decodable {
    let id: String
    let nodes: [Node]
    let expectedTabOwners: [String?]?
    let scoped: Scoped?
  }

  let cases: [Case]
}

final class SnapshotRoleContextTests: XCTestCase {
  private func goldenCases() throws -> [RoleGolden.Case] {
    let data = try Data(contentsOf: contractsFixtureURL("snapshot-role-vocabulary.json"))
    return try JSONDecoder().decode(RoleGolden.self, from: data).cases
      .filter { $0.expectedTabOwners != nil }
  }

  private func acquisition(_ golden: RoleGolden.Case) -> SnapshotAcquisition {
    var depthByIndex: [Int: Int] = [:]
    let nodes = golden.nodes.map { node -> RawAXNode in
      let depth = node.parentIndex.flatMap { depthByIndex[$0].map { $0 + 1 } } ?? 0
      depthByIndex[node.index] = depth
      return RawAXNode(
        index: node.index, type: node.type, label: node.label, identifier: nil, value: nil,
        rect: SnapshotRect(x: 0, y: 0, width: 390, height: 844), enabled: true,
        focused: nil, selected: nil, hittable: true, depth: depth, parentIndex: node.parentIndex,
        hiddenContentAbove: nil, hiddenContentBelow: nil
      )
    }
    return SnapshotAcquisition(
      hint: SnapshotPresentation.captureHint(
        for: PresentationOptions(interactiveOnly: false, depth: nil, scope: nil, raw: true)),
      nodes: nodes,
      truncated: false,
      effectiveDepth: nil,
      viewport: .reported(box: CGRect(x: 0, y: 0, width: 390, height: 844))
    )
  }

  func testAcquisitionProvesExactlyTheGoldenTabOwnership() throws {
    let cases = try goldenCases()
    XCTAssertFalse(cases.isEmpty)
    for golden in cases {
      XCTAssertEqual(
        acquisition(golden).nodes.map { $0.roleContext?.tabOwner?.rawValue },
        golden.expectedTabOwners,
        golden.id
      )
    }
  }

  func testScopedPresentationCarriesOwnershipItsScopeRemoved() throws {
    let cases = try goldenCases().filter { $0.scoped != nil }
    XCTAssertFalse(cases.isEmpty)
    for golden in cases {
      let scoped = try XCTUnwrap(golden.scoped)
      let result = SnapshotPresentation.presentRaw(
        acquisition(golden),
        options: PresentationOptions(interactiveOnly: false, depth: nil, scope: scoped.scope, raw: true)
      )
      XCTAssertEqual(result.nodes.map { $0.roleContext?.tabOwner?.rawValue }, scoped.expectedTabOwners, golden.id)
      let payload = try XCTUnwrap(
        JSONSerialization.jsonObject(with: JSONEncoder().encode(result.nodes)) as? [[String: Any]])
      XCTAssertEqual(
        payload.map { ($0["roleContext"] as? [String: Any])?["tabOwner"] as? String },
        scoped.expectedTabOwners,
        golden.id
      )
    }
  }

  func testNodeWithoutOwnerEncodesNoRoleContext() throws {
    let golden = try XCTUnwrap(try goldenCases().first { $0.id == "ios-tab-through-structural-wrapper" })
    let result = SnapshotPresentation.presentRaw(
      acquisition(golden),
      options: PresentationOptions(interactiveOnly: false, depth: nil, scope: nil, raw: true)
    )
    let payload = try XCTUnwrap(
      JSONSerialization.jsonObject(with: JSONEncoder().encode(result.nodes[0])) as? [String: Any])
    XCTAssertNil(payload["roleContext"])
  }
}
