import XCTest
import AgentDeviceSnapshotPresentation

/// The out-of-process shell that presents a platform's blocking system modals — permission prompts
/// such as App Tracking Transparency, and the `Open in “<App>”?` launch confirmation — over the
/// session app. The app's own tree never contains them, so the modal probe reads the host instead.
enum SystemModalHost: String, CaseIterable {
  /// iOS, iPadOS and visionOS.
  case springboard = "com.apple.springboard"
  /// tvOS. SpringBoard does not run there (#1351); com.apple.PineBoard does, and an XCTest probe
  /// of it exposed the ATT alert with its title, its Allow / Ask App Not to Track buttons, and
  /// focus on the focused button (#4653).
  case pineboard = "com.apple.PineBoard"

  /// Whether this host's modal nodes report which action holds focus. tvOS drives by focus:
  /// `select` activates the focused button. A position-answered host is tapped where its buttons
  /// sit, and its modal tree stays focus-free.
  var reportsFocusedAction: Bool { self == .pineboard }
}

/// The runtime platform as the host table names it.
enum SystemModalRuntimePlatform: String, CaseIterable {
  case ios
  case ipados
  case visionos
  case tvos
  case macos
  case watchos
}

/// Which shell, if any, hosts the blocking system modals of each platform. A platform whose shell
/// presents no such modal names none, and the probe stays off there (#1351 removed the tvOS
/// SpringBoard probe: SpringBoard does not run on tvOS).
enum SystemModalHostPolicy {
  static func host(for platform: SystemModalRuntimePlatform) -> SystemModalHost? {
    switch platform {
    case .ios, .ipados, .visionos: return .springboard
    case .tvos: return .pineboard
    case .macos, .watchos: return nil
    }
  }

  /// The host of the platform this binary compiles for, read off the table above so the table
  /// stays the one source.
  static let platform: SystemModalHost? = {
    #if os(tvOS)
      let runtime: SystemModalRuntimePlatform = .tvos
    #elseif os(macOS)
      let runtime: SystemModalRuntimePlatform = .macos
    #elseif os(watchOS)
      let runtime: SystemModalRuntimePlatform = .watchos
    #elseif os(visionOS)
      let runtime: SystemModalRuntimePlatform = .visionos
    #else
      let runtime: SystemModalRuntimePlatform = .ios
    #endif
    return host(for: runtime)
  }()
}

extension RunnerTests {
  enum BlockingSystemModalResolution {
    case absent
    case unresolved
    case resolved(RunnerAlert)
  }

  func resolveBlockingSystemModal(deadline: Date) -> BlockingSystemModalResolution {
    guard let hostApp = systemModalHostApp else { return .absent }
    do {
      guard let modal = try firstBlockingSystemModal(in: hostApp, deadline: deadline) else {
        return .absent
      }
      let actions = try readModalActions(in: modal.root, deadline: deadline, host: systemModalHost)
      if RemoteHostedSystemModalPolicy.shouldProbeRemoteHost(host: systemModalHost, hostActionCount: actions.count) {
        guard let remote = try remoteHostedSystemModal(deadline: deadline) else { return .unresolved }
        return .resolved(remote)
      }
      // A zero-action modal on a host with no remote mirror is a read the runner cannot answer:
      // unresolved, never an absence and never an empty alert.
      guard !actions.isEmpty else { return .unresolved }
      return .resolved(RunnerAlert(
        root: modal.root, ownerApp: hostApp, actions: actions,
        source: .blockingSystemModal, window: modal.window, windowFrame: modal.screenFrame
      ))
    } catch {
      if case ModalReadFailure.deadlineExceeded = error {
        NSLog("AGENT_DEVICE_RUNNER_SYSTEM_MODAL_PROBE_DEADLINE stage=required-read")
      }
      return .unresolved
    }
  }

  // AccessorySetupUI mirrors into SpringBoard, but its mirrored elements are not
  // reliably hittable. Query the host directly; activating it breaks the picker.
  private static let remoteSystemModalHostBundleIds = [
    "com.apple.AccessorySetupUI"
  ]

  private func remoteHostedSystemModal(deadline: Date) throws -> RunnerAlert? {
    for bundleId in Self.remoteSystemModalHostBundleIds {
      let host = XCUIApplication(bundleIdentifier: bundleId)
      let state = try readModalValue(deadline: deadline) { host.state }
      guard RemoteHostedSystemModalPolicy.isEligibleHostState(state) else { continue }

      let actions = try readModalActions(in: host, deadline: deadline)
      guard !actions.isEmpty else { continue }
      return RunnerAlert(
        root: host, ownerApp: host, actions: actions,
        source: .blockingSystemModal, window: nil
      )
    }
    return nil
  }
}

enum RemoteHostedSystemModalPolicy {
  /// Whether a blocking modal probes the remote-host mirror. Only SpringBoard mirrors a remote
  /// host's modal elements into its own tree, and only a zero-action modal needs the mirror;
  /// another host's zero-action modal has no mirror to prove and stays unresolved.
  static func shouldProbeRemoteHost(host: SystemModalHost?, hostActionCount: Int) -> Bool {
    hostActionCount == 0 && host == .springboard
  }

  static func isEligibleHostState(_ state: XCUIApplication.State) -> Bool {
    state == .runningForeground
  }
}
