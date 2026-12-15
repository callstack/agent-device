import XCTest
import AgentDeviceSnapshotPresentation

#if AGENT_DEVICE_RUNNER_UNIT_TESTS
private struct ScrollViewportPolicyFixture: Decodable {
  struct Frame: Decodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double

    var cgRect: CGRect {
      CGRect(x: x, y: y, width: width, height: height)
    }
  }

  struct Constants: Decodable {
    let minVisibleFraction: Double
    let accessoryAllowance: Double
  }

  struct Expected: Decodable {
    let kind: String
    let viewport: Frame?
    let keyboardMinY: Double?
    let visibleHeight: Double?
  }

  struct TestCase: Decodable {
    let name: String
    let viewport: Frame
    let keyboard: Frame
    let expected: Expected
  }

  let constants: Constants
  let cases: [TestCase]
}

extension RunnerTests {
  func testScrollStartsClearOfStickyBarsAndReportsShortenedTravel() throws {
    let frame = CGRect(x: 0, y: 0, width: 390, height: 844)
    let viewport = RunnerScrollViewport.swipe(planFrame: frame, keyboardMinY: nil)
    func plan(above y: Double, endingAt end: Double = 844) -> RunnerScrollGesturePlan? {
      let bar = CGRect(x: 0, y: y, width: 390, height: end - y)
      guard case .gesture(let gesture) = viewport.gestureDispatch(
        direction: .down, amount: 0.65, pixels: nil, container: frame, startOccluders: [bar]
      ) else { return nil }
      return gesture.plan
    }
    let clear = try XCTUnwrap(plan(above: 700))
    XCTAssertEqual([clear.x1, clear.y1, clear.x2, clear.y2], [195, 675, 195, 125])
    let shifted = try XCTUnwrap(plan(above: 664))
    XCTAssertLessThan(shifted.y1, 664)
    XCTAssertEqual(shifted.y1 - shifted.y2, clear.y1 - clear.y2)
    let floating = try XCTUnwrap(plan(above: 610, endingAt: 745))
    XCTAssertGreaterThan(floating.y1, 745)
    XCTAssertEqual(floating.travelPixels, clear.travelPixels)
    let short = try XCTUnwrap(plan(above: 600))
    XCTAssertLessThan(short.y1, 600)
    XCTAssertEqual(short.y2, 84)
    XCTAssertEqual(short.travelPixels, short.y1 - short.y2)
  }

  func testScrollUsesPaddedLaneOnlyWhenTheContainerCannotFitIt() throws {
    let frame = CGRect(x: 0, y: 0, width: 390, height: 844)
    let plan = RunnerScrollGesturePlan(x1: 195, y1: 675, x2: 195, y2: 125, travelPixels: 549)
    let header = CGRect(x: 0, y: 0, width: 390, height: 60)
    let narrow = CGRect(x: 10, y: 100, width: 12, height: 300)
    let fallback = try XCTUnwrap(plan.insideVerticalContainer(header, avoiding: [], in: frame))
    XCTAssertEqual([fallback.y1, fallback.y2], [plan.y1, plan.y2])
    let clamped = try XCTUnwrap(plan.insideVerticalContainer(narrow, avoiding: [], in: frame))
    XCTAssertEqual([clamped.x1, clamped.y1, clamped.y2], [plan.x1, 391, 108])
    XCTAssertNil(plan.insideVerticalContainer(frame, avoiding: [frame], in: frame))
  }

  func testScrollFitsAnOffsetFormInsideTheKeyboardBand() {
    let band = CGRect(x: 100, y: 50, width: 390, height: 548)
    let form = CGRect(x: 330, y: 50, width: 160, height: 420)
    let frame = CGRect(x: 100, y: 50, width: 390, height: 844)
    let keyboard = CGRect(x: 330, y: 610, width: 160, height: 284)
    let full = RunnerScrollViewport.swipe(planFrame: frame, keyboardMinY: nil)
    func clip(for container: CGRect) -> RunnerScrollKeyboardClip {
      guard case .gesture(let gesture) = full.gestureDispatch(
        direction: .down, amount: 0.65, pixels: nil, container: container, startOccluders: []
      ) else { XCTFail("No swipe"); return .unobstructed }
      return ScrollViewportPolicy.clip(
        viewport: frame, keyboard: keyboard, swipe: gesture
      )
    }
    XCTAssertEqual(clip(for: frame), .unobstructed)
    let clip = clip(for: form)
    let viewport = ScrollViewportPolicy.frames(referenceFrame: frame, clip: clip)
    guard case .gesture(let gesture) = viewport.gestureDispatch(
      direction: .down, amount: 0.65, pixels: nil, container: form, startOccluders: []
    ) else { return XCTFail("Expected a swipe inside the form") }
    let points = gesture.screenPoints
    XCTAssertEqual([points.x, points.y, points.x2, points.y2], [395, 461, 395, 105])
    XCTAssertEqual(gesture.plan.y1, 411)
    XCTAssertEqual(gesture.plan.y2, 55)
    XCTAssertEqual(gesture.plan.x1, gesture.plan.x2)
    XCTAssertTrue(form.contains(CGPoint(x: band.minX + gesture.plan.x1, y: band.minY + gesture.plan.y1)))
  }

  func testHorizontalScrollChecksTheWholeLaneForAFloatingKeyboard() {
    let frame = CGRect(x: 0, y: 0, width: 800, height: 600)
    let viewport = RunnerScrollViewport.swipe(planFrame: frame, keyboardMinY: nil)
    guard case .gesture(let swipe) = viewport.gestureDispatch(
      direction: .right, amount: 0.65, pixels: nil, container: nil, startOccluders: []
    ) else { return XCTFail("Expected a horizontal swipe") }
    let keyboard = CGRect(x: 550, y: 250, width: 250, height: 200)
    guard case .avoided = ScrollViewportPolicy.clip(viewport: frame, keyboard: keyboard, swipe: swipe)
    else { return XCTFail("The keyboard covers the start") }
    XCTAssertEqual(ScrollViewportPolicy.clip(
      viewport: frame, keyboard: keyboard.offsetBy(dx: 0, dy: 100), swipe: swipe
    ), .unobstructed)
  }

  func testScrollRefusesWhenKeyboardLeavesOnlyTheListsInset() {
    let band = CGRect(x: 0, y: 0, width: 390, height: 548)
    let viewport = RunnerScrollViewport.swipe(planFrame: band, keyboardMinY: 560)
    let list = CGRect(x: 0, y: 538, width: 390, height: 300)
    guard case .occluded(let minY, let height) = viewport.gestureDispatch(
      direction: .down, amount: nil, pixels: nil, container: list, startOccluders: []
    ) else { return XCTFail("No drag fits inside the clipped list") }
    XCTAssertEqual(minY, 560)
    XCTAssertEqual(height, 10)
  }

  func testRefreshAvoidsTheBarAtTheClampedPullStart() {
    let viewport = RunnerScrollViewport.swipe(
      planFrame: CGRect(x: 0, y: 0, width: 400, height: 800), keyboardMinY: nil
    )
    let list = CGRect(x: 0, y: 300, width: 400, height: 500)
    let bar = CGRect(x: 0, y: 300, width: 400, height: 80)
    guard case .gesture(let gesture) = viewport.gestureDispatch(
      direction: .up, amount: 0.4, pixels: nil, container: list, startOccluders: [bar]
    ) else { return XCTFail("Expected a clear pull below the bar") }
    XCTAssertEqual(gesture.screenPoints.y, 381)
    XCTAssertEqual(gesture.screenPoints.y2, 701)
  }

  /// Golden parity table (#2500): every case in contracts/fixtures/scroll-keyboard-policy.json must
  /// agree with the vitest twin. Add cases there, never fork the rule.
  func testScrollViewportKeyboardClipMatchesGoldenParityTable() throws {
    let fixture = try loadScrollViewportPolicyFixture()
    XCTAssertFalse(fixture.cases.isEmpty, "parity table must not be empty")
    for testCase in fixture.cases {
      let clip = ScrollViewportPolicy.clip(
        viewport: testCase.viewport.cgRect,
        keyboard: testCase.keyboard.cgRect
      )
      switch testCase.expected.kind {
      case "unobstructed":
        XCTAssertEqual(clip, .unobstructed, testCase.name)
      case "avoided":
        let expectedFrame = try XCTUnwrap(testCase.expected.viewport, testCase.name).cgRect
        let expectedMinY = try XCTUnwrap(testCase.expected.keyboardMinY, testCase.name)
        XCTAssertEqual(
          clip,
          .avoided(frame: expectedFrame, keyboardMinY: expectedMinY),
          testCase.name
        )
      case "occluded":
        let expectedMinY = try XCTUnwrap(testCase.expected.keyboardMinY, testCase.name)
        let expectedVisibleHeight = try XCTUnwrap(testCase.expected.visibleHeight, testCase.name)
        XCTAssertEqual(
          clip,
          .occluded(keyboardMinY: expectedMinY, visibleHeight: expectedVisibleHeight),
          testCase.name
        )
      default:
        XCTFail("unknown expected kind `\(testCase.expected.kind)` in \(testCase.name)")
      }
    }
  }

  /// The thresholds are the table's, not RunnerScrollViewportPolicy.swift's. The refusal reason
  /// and the runner code are each one side's own vocabulary: the reason is what the host publishes,
  /// the code is what this runner answers with, and neither is a shared clip constant.
  func testScrollViewportPolicyUsesParityTableConstants() throws {
    let constants = try loadScrollViewportPolicyFixture().constants
    XCTAssertEqual(constants.minVisibleFraction, ScrollViewportPolicy.minVisibleFraction)
    XCTAssertEqual(constants.accessoryAllowance, ScrollViewportPolicy.accessoryAllowance)
  }

  private func loadScrollViewportPolicyFixture() throws -> ScrollViewportPolicyFixture {
    let fixtureURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent() // UnitTests
      .deletingLastPathComponent() // AgentDeviceRunnerUITests
      .deletingLastPathComponent() // AgentDeviceRunner
      .deletingLastPathComponent() // runner
      .deletingLastPathComponent() // apple
      .deletingLastPathComponent() // repo root
      .appendingPathComponent("contracts")
      .appendingPathComponent("fixtures")
      .appendingPathComponent("scroll-keyboard-policy.json")
    return try JSONDecoder().decode(
      ScrollViewportPolicyFixture.self,
      from: Data(contentsOf: fixtureURL)
    )
  }
}
#endif
