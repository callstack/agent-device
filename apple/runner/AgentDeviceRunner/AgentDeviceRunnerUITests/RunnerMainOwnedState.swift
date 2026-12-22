import XCTest

/// Identity of the target app binding used to scope per-target runner observations.
struct TargetAppBinding: Equatable {
  let bundleId: String?
  let processIdentifier: Int?
}

/// Display size confirmed by a resolved window for one app target binding. Persists across the
/// per-command `soleDisplayPortraitSize` reset so rotated taps can keep taking the zero-query
/// deferred route while the screen size and target binding match (#5804).
struct ConfirmedSoleDisplaySize: Equatable {
  let portraitSize: CGSize
  let bundleId: String?
  let processIdentifier: Int?
}

/// Runner state only the main thread reads or writes. Off-main code reads target identity from a
/// `SnapshotCaptureTarget` taken on main and writes through `applyMainOwnedSnapshotState`.
@MainActor
final class RunnerMainOwnedState {
  var app: XCUIApplication?
  var bundleId: String?
  var processIdentifier: Int?
  var accessibilityHealth: RunnerAccessibilityHealth = .unknown
  /// When the first interaction after an XCTest snapshot may run. The guarantee is a minimum gap
  /// *since the snapshot finished*, not a pause at the interaction: a caller that already spent
  /// that gap elsewhere has satisfied it and waits for nothing. `nil` = no snapshot is pending
  /// stabilization.
  var postSnapshotInteractionReadyUptime: TimeInterval?
  /// The device's only screen in portrait points, kept for the rest of the command after its first
  /// successful read. Each command reads it again, because display scaling can change it while the
  /// runner runs; orientation is applied per gesture.
  var soleDisplayPortraitSize: CGSize?
  /// Last `soleDisplayPortraitSize` confirmed by a resolved window for the current app binding.
  var confirmedSoleDisplaySize: ConfirmedSoleDisplaySize?
  /// Target app binding whose window validation failed with an AX rejection (#5804).
  var windowValidationFailedBinding: TargetAppBinding?

  nonisolated init() {}
}

/// The runner's one entry into main-actor isolation from code that is on the main thread without
/// being statically isolated: the main hops of `runMainThreadWork` and `applyMainOwnedSnapshotState`,
/// and the blocks XCTest calls back. `MainActor.assumeIsolated` traps when the caller is off main.
/// It returns only `Sendable` values, so the result leaves through a captured `Result`: a
/// `T: Sendable` bound would promise something no gate checks.
func runOnMainActor<T>(_ work: @MainActor () throws -> T) -> Result<T, Error> {
  var result: Result<T, Error>?
  MainActor.assumeIsolated {
    result = Result { try work() }
  }
  return result!
}
