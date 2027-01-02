import AgentDeviceSnapshotPresentation

// MARK: - Wire Models

enum CommandType: String, Codable, CaseIterable {
  case tap
  case mouseClick
  case longPress
  case drag
  case remotePress
  case type
  case swipe
  case scroll
  case desktopScroll
  case findText
  case querySelector
  case readText
  /// Hit-tests the screen at a point and reads the receiving element up to the target's frame.
  case touchReceiver
  case snapshot
  case accessibilityAudit
  case voiceover
  case screenshot
  case backInApp
  case home
  case rotate
  case appSwitcher
  case actionButton
  case volumeUp
  case volumeDown
  case lockScreen
  case unlockScreen
  case keyboardDismiss
  case keyboardReturn
  case keyboardPress
  case keyboardStatus
  case alert
  case sequence
  case gesture
  case gestureViewport
  case recordStart
  case recordStop
  case status
  case uptime
  case appState
  /// Reads the Simulator AX bridge tree on the transport, off the XCTest main thread.
  case snapshotBridge
  case pasteboardWrite
  case activate
  case terminate
  case targetReset
  /// Ends the runner after `durationMs` without another command; any later command cancels it.
  case idleStop
  case shutdown
}

/// What the runner may do about a command whose app is not running. This is the only fact that
/// decides whether a stopped app is started, so it is declared per command rather than inferred
/// from whether the command may be replayed (#2890).
enum CommandLaunchPolicy: Equatable {
  /// Preparation brings no app forward and binds no target: the command answers from the runner's own
  /// capture and state, or drives the runner's own lifecycle, so it is served the standing cached
  /// target. A surface that is genuinely presented is served in place instead, which is the prepared
  /// contract those commands had before the launch-policy axis (#2438). No member's response body
  /// reads the prepared target or the disclosed surface: the names a `.noApp` command answers from
  /// are its own capture and state, or the bundle it names — which is why neither prepared fact
  /// needs a consumer here, and why a proof of this arm is a preparation test. Scoped to
  /// preparation either way: a command body may still go to the app it names, as macOS `screenshot`
  /// does.
  case noApp
  /// Answers from the surface that already has focus, where activating an app would cancel exactly
  /// what the command is about: an in-place system surface, or a press that belongs to the system.
  /// When PineBoard hosts the prompt, alert commands inspect or answer it without activating the app behind it.
  case presentedSurface
  /// Refuses with `APP_NOT_RUNNING` rather than starting a stopped app, because `activate()` on a
  /// not-running app is a bare launch (#2852). The refusal is about a session app, so it answers an
  /// explicitly requested bundle id; a request naming no app has no session app to refuse. It is
  /// enforced on iOS only: `relaunchAdmission` is `#if os(iOS)`, the platform that can read an app's
  /// state without launching it. Off iOS these commands keep the activation route they had before
  /// this axis existed, and no refusal can occur there.
  /// On macOS the policy also decides the foreground question: a read of an app that is running
  /// behind other windows is served in place without raising it, while a stopped app keeps the
  /// activating route's launch (#3254; record in #3338).
  case existingApp
  /// Brings the app forward, which bare-launches it when it is not running.
  case mayLaunch
}

/// Runner command traits.
///
/// Single source of truth for how the runner classifies one request. Each fact names the one
/// decision that reads it, so opting a command out of a decision is a declaration about that
/// decision alone and cannot silently move another. `Command.traits` resolves them against the
/// request, so a payload-dependent fact is settled once instead of re-read per consumer.
///
/// Commands that decide alike share one named group instead of repeating a literal per fact, and a
/// group spells only the facts that reach its commands; a fact an arm answers before reading falls
/// to the initializer's default. The completeness test pins every fact on every command either way,
/// so a default that stopped matching its consumer is a red row rather than a silent one (#2890
/// review). The groups are file-private so a test of the classification has to spell the facts
/// rather than re-derive them from the same names.
///
/// The classification is load-bearing for ADR-0002 session invalidation: `retryOnSessionLoss` gates
/// the retry that clears the cached target, and `launchPolicy` — never the retry fact —
/// decides whether a stopped app is brought up.
struct CommandTraits {
  /// Whether the command needs the foreground-guard + stabilization preflight before running.
  let isInteraction: Bool
  /// Whether the command is eligible for the session-invalidating retry.
  let retryOnSessionLoss: Bool
  /// What the runner may do when the command's app is not running. No command inherits a launch
  /// answer from how it was classified for anything else.
  let launchPolicy: CommandLaunchPolicy
  /// Whether an XCTest-recorded failure during this command turns its own healthy response into a
  /// failure and invalidates the session. That conversion is the only evidence a mutation with no
  /// settle and no post-action observation ever landed, while a command that reports the runner's own
  /// state or drives its lifecycle has no user-visible mutation to prove.
  let convertsRecordedFailure: Bool
  /// Whether the journal may store this command's response JSON, subject to its byte limit.
  let retainsJournalResponseJson: Bool
  /// Whether a finished command may execute again under the same id after a lost reply.
  let isReadOnly: Bool

  init(
    isInteraction: Bool = false,
    retryOnSessionLoss: Bool = false,
    launchPolicy: CommandLaunchPolicy,
    convertsRecordedFailure: Bool = false,
    retainsJournalResponseJson: Bool,
    isReadOnly: Bool
  ) {
    self.isInteraction = isInteraction
    self.retryOnSessionLoss = retryOnSessionLoss
    self.launchPolicy = launchPolicy
    self.convertsRecordedFailure = convertsRecordedFailure
    self.retainsJournalResponseJson = retainsJournalResponseJson
    self.isReadOnly = isReadOnly
  }
}

fileprivate extension CommandTraits {
  /// Element interactions: bring the session app forward, run the preflight, and owe the
  /// recorded-failure conversion for whatever the gesture did.
  static let interaction = CommandTraits(
    isInteraction: true,
    launchPolicy: .mayLaunch,
    convertsRecordedFailure: true,
    retainsJournalResponseJson: true,
    isReadOnly: false
  )

  /// Mutations the runner performs without the element-interaction preflight. NOTE: `mouseClick`
  /// stays non-interaction for now — it is macOS-only and the foreground guard interacts with
  /// bespoke macOS activation, so classifying it needs a macOS smoke check first (tracked as a
  /// follow-up).
  static let appMutation = CommandTraits(
    launchPolicy: .mayLaunch, convertsRecordedFailure: true, retainsJournalResponseJson: true,
    isReadOnly: false
  )

  /// Reads of the session app: replayable after session invalidation, and refused rather than
  /// answered by starting the app.
  static func appRead(retainsJournalResponseJson: Bool) -> CommandTraits {
    CommandTraits(
      retryOnSessionLoss: true, launchPolicy: .existingApp,
      retainsJournalResponseJson: retainsJournalResponseJson,
      isReadOnly: true
    )
  }

  /// Selector resolution is an observation: it refuses a stopped app instead of bare-launching it,
  /// and the runner still must not replay it after session invalidation. Those are two facts about
  /// one command, which is why they are two declarations (#2890). The refusal is the iOS-enforced
  /// half: off iOS a selector read of a stopped app still activates it, as it did before this axis.
  static let selectorResolution = CommandTraits(
    launchPolicy: .existingApp,
    convertsRecordedFailure: true,
    retainsJournalResponseJson: true,
    isReadOnly: true
  )

  /// Reads the runner answers from its own capture and state, so preparation never brings an app
  /// forward; a capture aimed at an app still observes that app while it executes.
  static func runnerCaptureRead(retainsJournalResponseJson: Bool) -> CommandTraits {
    CommandTraits(
      retryOnSessionLoss: true, launchPolicy: .noApp,
      retainsJournalResponseJson: retainsJournalResponseJson,
      isReadOnly: true
    )
  }

  /// The runner's own lifecycle: no session app is brought forward, and no mutation is proven.
  static let runnerLifecycle = CommandTraits(launchPolicy: .noApp, retainsJournalResponseJson: true, isReadOnly: false)

  /// Device state the runner sets from its own process, such as the pasteboard: no app is brought
  /// forward, since the state belongs to the device rather than to the session app, and no UI
  /// mutation is proven.
  static let deviceState = CommandTraits(launchPolicy: .noApp, retainsJournalResponseJson: true, isReadOnly: false)

  /// Commands hosted by the surface that already has focus, which no activation may cancel. A
  /// hardware press belongs to the system rather than to the session app, and an alert answers from
  /// the modal where it sits; both mutate.
  static let presentedSurfaceMutation = CommandTraits(
    launchPolicy: .presentedSurface,
    convertsRecordedFailure: true,
    retainsJournalResponseJson: true,
    isReadOnly: false
  )

  /// `alert get` changes nothing, so it is the one alert action that may be replayed.
  static let presentedSurfaceQuery = CommandTraits(
    retryOnSessionLoss: true,
    launchPolicy: .presentedSurface,
    retainsJournalResponseJson: true,
    isReadOnly: true
  )
}

extension CommandTraits {
  /// The commands that own the remembered text-entry witness instead of invalidating it: `tap`
  /// records it (and clears it where a tap demonstrably did not land), and `type` reads the one this
  /// command relies on.
  static let textEntryWitnessOwners: Set<CommandType> = [.tap, .type]
}

extension Command {
  /// Whether arriving at the prepared command path invalidates a remembered text-entry tap. Not a
  /// separate trait: everywhere but the two owner commands, having a mutation to prove makes the
  /// witness stale, so this reads `convertsRecordedFailure` and that set rather than declaring a
  /// fact no command would answer for itself (#2890 review). `executeOnMainPrepared` is its only
  /// consumer, and the exhaustive table test pins the answer for every command.
  var invalidatesRememberedTextEntryTap: Bool {
    traits.convertsRecordedFailure && !CommandTraits.textEntryWitnessOwners.contains(command)
  }
}

struct CoordinateTapTextInputEvidence: Codable {
  let targetBundleId: String
  let point: RunnerGesturePoint
  let textInputRects: [RunnerGestureViewport]
}

/// The wire spelling of the lit panel the host names for a multi-panel device (ADR 0025).
struct RunnerLitPanelFact: Codable {
  let displayId: UInt
  let widthPt: Double
  let heightPt: Double
}

/// Explicit non-default iOS session surface addressed directly by the runner.
enum RunnerSurface: String, Codable, Equatable {
  case springboard
}

struct Command: Codable {
  let command: CommandType
  let commandId: String?
  let statusCommandId: String?
  let appBundleId: String?
  let surface: String?
  let keyboardPress: RunnerKeyboardPress?
  let text: String?
  let selectorKey: String?
  let selectorValue: String?
  /// `querySelector` only: answer the lean per-element hittability read instead of a node.
  let hittabilityProbe: Bool?
  /// `touchReceiver` only: the frame of the element the press means to reach.
  let targetRect: SnapshotRect?
  let allowNonHittableCoordinateFallback: Bool?
  let delayMs: Int?
  let textEntryMode: String?
  var simulatorFieldEdits: Bool? = nil
  let action: String?
  /// `alert accept` only: tap nothing unless the resolved alert is the marked launch confirmation.
  let launchConfirmationOnly: Bool?
  let includesKeyboard: Bool?
  let displayViewport: Bool?
  let x: Double?
  let y: Double?
  let button: String?
  let remoteButton: String?
  let x2: Double?
  let y2: Double?
  let durationMs: Double?
  let timeoutMs: Double?
  let direction: String?
  let amount: Double?
  let pixels: Double?
  let scrollReleaseBehavior: ScrollReleaseBehavior?
  let scrollContainerRect: SnapshotRect?
  let scrollStartOccluders: [SnapshotRect]?
  let orientation: String?
  let gesturePlan: RunnerGesturePlan?
  let outPath: String?
  let fps: Int?
  let interactiveOnly: Bool?
  let preferredBackend: String?
  let customActions: Bool?
  let observeOnly: Bool?
  let depth: Int?
  let scope: String?
  let raw: Bool?
  let fullscreen: Bool?
  let inlineScreenshot: Bool?
  let synthesized: Bool?
  let coordinateTapTextInputEvidence: CoordinateTapTextInputEvidence?
  let litPanel: RunnerLitPanelFact?
  let sequenceOrientation: Int?
  let steps: [SequenceStep]?
  let snapshotBridge: SnapshotBridgeCommandPayload?
}

extension Command {
  /// Validated non-default iOS surface when `surface` names `"springboard"`.
  /// Absent or `"app"` returns `nil` so app-session routing stays unchanged.
  var resolvedIosSurface: RunnerSurface? {
    guard let raw = surface?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
      !raw.isEmpty, raw != "app"
    else {
      return nil
    }
    return RunnerSurface(rawValue: raw)
  }

  /// How the runner classifies this request. Exhaustive by construction: a new CommandType cannot
  /// compile without choosing a group, and the facts that depend on the payload are settled here
  /// rather than re-read by each consumer.
  var traits: CommandTraits {
    switch command {
    case .voiceover:
      return .runnerCaptureRead(retainsJournalResponseJson: true)

    // The gesture families, each classified with what it is built from. keyboardReturn is the
    // sibling of keyboardDismiss (missing from the historical switch — drift the table now
    // prevents). .scroll is the fused frame-resolve + drag scroll and .desktopScroll the macOS
    // frame-resolve + wheel event sibling of .drag; .sequence is the fused multi-step batch.
    case .tap, .type, .longPress, .drag, .remotePress, .swipe, .scroll, .desktopScroll,
         .backInApp, .rotate, .appSwitcher,
         .keyboardDismiss, .keyboardReturn, .sequence, .gesture:
      return .interaction

    case .keyboardPress:
      return CommandTraits(
        isInteraction: true, launchPolicy: .existingApp, convertsRecordedFailure: true,
        retainsJournalResponseJson: true, isReadOnly: false
      )

    case .findText, .readText, .touchReceiver, .gestureViewport, .keyboardStatus,
         .accessibilityAudit:
      return .appRead(retainsJournalResponseJson: true)

    case .snapshot:
      return .appRead(retainsJournalResponseJson: false)

    // appState reads the session app's XCUIApplication.state; bringing no app forward is what makes
    // its answer the state the app is in, not the one a repair leaves.
    case .status, .appState:
      return .runnerCaptureRead(retainsJournalResponseJson: true)

    // The bridge read answers from AXRuntime, never through the session app, and the transport serves
    // it before the journal, so no response is ever stored to replay.
    case .snapshotBridge:
      return .runnerCaptureRead(retainsJournalResponseJson: false)

    case .screenshot:
      return .runnerCaptureRead(retainsJournalResponseJson: false)

    case .alert:
      return (action ?? "get").lowercased() == "get"
        ? .presentedSurfaceQuery
        : .presentedSurfaceMutation

    case .recordStop, .uptime, .terminate, .targetReset, .idleStop, .shutdown:
      return .runnerLifecycle

    case .pasteboardWrite:
      return .deviceState

    // The lock screen belongs to the system: activating the session app first would dismiss the
    // lock screen `lockScreen` shows, or bring forward the app `unlockScreen` must leave in place.
    case .actionButton, .volumeUp, .volumeDown, .lockScreen, .unlockScreen:
      return .presentedSurfaceMutation

    case .querySelector:
      return .selectorResolution

    // The watchOS Digital Crown press acts on whatever is on screen: from an app it shows the watch
    // face, and from the face it opens the app grid. Like the other hardware presses, it must not
    // bring the session app forward first.
    case .home:
#if os(watchOS)
      return .presentedSurfaceMutation
#else
      return .appMutation
#endif

    case .mouseClick, .recordStart, .activate:
      return .appMutation
    }
  }
}

/// One request to the Simulator AX bridge reader that the runner serves (`RunnerSnapshotBridge.h`). The
/// bounds are the guest bridge's own `describe` fields; `expectedPid` and `expectedProcessStartTime` name
/// the app generation the host planned the read against.
struct SnapshotBridgeCommandPayload: Codable {
  let verb: String
  let requestId: String
  let generation: String?
  let expectedPid: Int?
  let expectedProcessStartTime: String?
  let maxDepth: Int?
  let maxNodes: Int?
  let maxDurationMs: Int?
  let maxResponseBytes: Int?
  let nativeLevelsHint: Int?
  let surfaceHostExecutables: [String]?
}

enum ScrollReleaseBehavior: String, Codable {
  case controlled
  case inertial
}

/// Canonical one- or two-pointer plan produced by the portable TypeScript planner.
struct RunnerGesturePlan: Codable {
  let topology: String
  let intent: String
  let executionProfile: String?
  /// `runnerScreenEdgeContactOrigin` when the contact starts as a screen-edge touch.
  let contactOrigin: String?
  let durationMs: Double
  let viewport: RunnerGestureViewport
  let pointers: [RunnerGesturePointer]
}

struct RunnerGestureViewport: Codable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

struct RunnerGesturePointer: Codable {
  let pointerId: Int
  let samples: [RunnerGestureSample]
}

struct RunnerGestureSample: Codable {
  let offsetMs: Double
  let point: RunnerGesturePoint
}

struct RunnerGesturePoint: Codable {
  let x: Double
  let y: Double
}

/// The most simultaneous contacts a gesture plan carries. Mirrors `GESTURE_MAX_CONTACTS` in
/// packages/contracts/src/gesture-plan-types.ts; a contracts test pins the two together.
let runnerGestureMaxContacts = 5

/// One allowlisted coordinate gesture step inside a fused `sequence` command.
/// `kind` is decoded as a raw String (not an enum) so the runner can return a clear
/// INVALID_ARGS for an unknown kind instead of a generic decode failure.
struct SequenceStep: Codable {
  let kind: String
  let x: Double?
  let y: Double?
  let durationMs: Double?
  let pauseMs: Double?
  /// For `tap` steps on iOS non-tv: use the synthesized HID fast path instead of the
  /// drag-based XCUICoordinate path, matching the individual command behavior.
  let synthesized: Bool?
  /// For a synthesized `tap` step after the first of one press series, in any chunk: on a
  /// simulator its contact goes down no sooner than 50 ms after the series' previous tap lifted.
  var continuesSeries: Bool? = nil
}

/// Per-step result for a `sequence` response. `ok:false` carries the failing step's
/// errorCode/errorMessage; execution stops at the first failed step.
struct SequenceStepResult: Codable {
  let ok: Bool
  let kind: String
  let errorCode: String?
  let errorMessage: String?
  var errorHint: String? = nil
  let gestureStartUptimeMs: Double?
  let gestureEndUptimeMs: Double?
}

struct Response: Codable {
  let ok: Bool
  var data: DataPayload?
  var error: ErrorPayload?
}

extension Response {
  // The daemon pairs this gesture-clock anchor with its own receipt time to map
  // gesture uptimes onto wall-clock for the recording touch overlay. Error responses
  // carry no anchor so the daemon falls back instead of pairing a stale value.
  func stampingCurrentUptimeMs(_ value: Double) -> Response {
    guard ok else { return self }
    var payload = data ?? DataPayload()
    payload.currentUptimeMs = value
    return Response(ok: ok, data: payload, error: error)
  }

  // The daemon reads this occupancy flag to decide whether a healthy response proves the runner
  // drained its watchdog-abandoned main-thread work. Only successful responses carry it; a refusal
  // is itself the busy signal and needs no stamp.
  func stampingCurrentMainThreadBusy(_ value: Bool) -> Response {
    guard ok else { return self }
    var payload = data ?? DataPayload()
    payload.runnerMainThreadBusy = value
    return Response(ok: ok, data: payload, error: error)
  }

  /// The serving command had to bring the bound app back to the foreground to answer at all.
  /// Stamped on the response of that command, never on a later one (#2682). Only successful
  /// responses carry it: a refusal is already the disclosure of a command that did not run.
  func stampingTargetActivation(_ value: TargetActivationFactPayload) -> Response {
    guard ok else { return self }
    var payload = data ?? DataPayload()
    payload.targetActivation = value
    return Response(ok: ok, data: payload, error: error)
  }
}

/// The display one runner screenshot came from, as the capture measured it rather than as the host
/// could guess. A runner capture can come from a different panel than the one the host resolved, so
/// density normalization has to read the scale of the image that was actually taken (#2728).
struct ScreenshotMetadataPayload: Codable {
  let displayID: UInt
  let pixelWidth: Int
  let pixelHeight: Int
  let pixelsPerPoint: Double
}

/// Foreground repair the runner performed while serving one command (#2682). `priorState` is the
/// bound app's `XCApplicationState` raw value read BEFORE `XCUIApplication.activate()` ran, so the
/// fact describes what was repaired rather than what the repair produced. `otherActiveApplicationPid`
/// names the only other application holding an active accessibility session when exactly one existed
/// — a liveness claim, not a foreground owner, since the private AX client exposes no ordering of
/// `activeApplications`, resolves no bundle id for an arbitrary app, and reports only pids.
struct TargetActivationFactPayload: Codable {
  let reason: String
  let priorState: Int
  let otherActiveApplicationPid: Int?
}

struct DataPayload: Codable {
  var auditIssues: [NativeAuditIssuePayload]?
  var enabled: Bool?
  var speech: String?
  var message: String?
  var imageBase64: String?
  var text: String?
  var found: Bool?
  var items: [String]?
  /// Set on an alert read that is the system-modal host's `Open in “<App>”?` launch confirmation, in
  /// the device's language; absent otherwise.
  var launchConfirmationPrompt: Bool?
  var nodes: [PresentedNode]?
  var truncated: Bool?
  var qualityPayload: SnapshotQualityPayload? = nil
  var snapshotQuality: SnapshotQuality?
  var snapshotQualityNotes: [SnapshotQualityNote]? = nil
  var snapshotViewport: SnapshotViewportPayload?
  /// Set when the capture describes an in-place system surface, not the app itself (#2438).
  var systemSurface: SystemSurfaceProvenancePayload?
  /// Whether this capture read a modal presentation over the app's own content (#3565). The runner's
  /// accessibility tree reports no UIKit class names, so a runner capture states `presented` from
  /// positive evidence and `unknown` otherwise; `absent` belongs to a producer that can read window
  /// structure, and a tier that classified nothing publishes no key at all.
  var presentedSurface: PresentedSurface?
  /// True when the post-alert physical-iOS probe saw SpringBoard owning central screen points over
  /// a full-screen session app. Disclosure only: the app tree remains intact.
  var springboardOverlay: Bool? = nil
  /// The keyboard band this capture measured, when the tier that answered reads keyboards at all
  /// (#2660). Absent means the query-sweep or private-AX tier answered, and the daemon's tap guard
  /// keeps deriving the band from the tree.
  var keyboard: KeyboardBandFactPayload?
  var gestureStartUptimeMs: Double?
  var gestureEndUptimeMs: Double?
  var x: Double?
  var y: Double?
  var x2: Double?
  var y2: Double?
  var referenceWidth: Double?
  var referenceHeight: Double?
  var currentUptimeMs: Double?
  var applicationState: String?
  var commandId: String?
  var lifecycleState: String?
  var lifecycleCommand: String?
  var lifecycleResponseOk: Bool?
  var lifecycleResponseJson: String?
  var lifecycleErrorCode: String?
  var lifecycleErrorMessage: String?
  var lifecycleErrorHint: String?
  /// The alert a recorded `accept` or `dismiss` choice refusal saw, as its live reply carried it.
  var lifecycleErrorAlertTitle: String?
  var lifecycleErrorAlertButtons: [String]?
  /// The field value a recorded `TEXT_ENTRY_MISMATCH` read back, as its live reply carried it.
  var lifecycleErrorActual: String?
  var visible: Bool?
  var wasVisible: Bool?
  var dismissed: Bool?
  var keyboardDismissMechanism: String?
  /// The kind of return key the visible keyboard offers, on a `keyboard status` answer. Absent when
  /// the keyboard is hidden, which is not the same claim as a key this read could not name.
  var keyboardReturnKey: String?
  /// The wording that return key carries, verbatim, so a localized or an app's custom key stays
  /// readable. Absent when the key carries none, or there is no key to read.
  var keyboardReturnKeyLabel: String?
  var orientation: String?
  // Scroll keyboard avoidance evidence (#2500): the swipe was clipped to the band above an
  // on-screen keyboard, and where that band ended. `referenceHeight` already names the clipped axis.
  var keyboardAvoided: Bool?
  var keyboardMinY: Double?
  var maestroNonHittableCoordinateFallbackUsed: Bool?
  /// The one-pointer motion schedule a planned gesture ran.
  var executionProfile: String?
  var textEntryRoute: String?
  /// A replacement whose field changed but whose value cannot echo the typed text: "unconfirmed",
  /// with the TS `FillUnconfirmedVerification` evidence in `requested`, `before`, `after`, `target`.
  var verification: String?
  var requested: String?
  var before: String?
  var after: String?
  var target: TextEntryVerificationTargetPayload?
  var runnerFatal: Bool?
  var runnerFatalReason: String?
  /// Whether main-thread XCTest work past the execution watchdog is still draining when this
  /// response is written. A private-AX snapshot can be served successfully while an abandoned tree
  /// crawl still grinds, so the healthy response must carry the live occupancy rather than let the
  /// daemon read `ok` as proof the runner drained (#2552).
  var runnerMainThreadBusy: Bool?
  /// The Simulator AX bridge envelope, serialized as the guest bridge would write it, so the host
  /// validates one envelope format whichever process read the tree.
  var snapshotBridgeEnvelope: String?
  var completedSteps: Int?
  var sequenceOrientation: Int?
  var failedStepIndex: Int?
  var sequenceResults: [SequenceStepResult]?
  var targetActivation: TargetActivationFactPayload?
  var observation: SnapshotObservationPayload?
  /// Present on a screenshot the runner captured from a display it resolved, alongside the
  /// `message` path or `imageBase64` payload that carries the image itself (#2728).
  var screenshotMetadata: ScreenshotMetadataPayload?
  /// The `querySelector` hittability probe: how many elements the selector matched, and, when
  /// exactly one did, its `isHittable` and frame.
  var matchCount: Int?
  var hittable: Bool?
  var rect: SnapshotRect?
  /// The `touchReceiver` read: `measured` beside `receiverChain`, `windowed` when the app does
  /// not fill the screen, or `failed` when the hit test or a read failed.
  var receiverRead: String?
  /// The element hit-tested at the point, then its ancestors, nearest first, up to the first
  /// one whose frame holds the target's frame. The chain never grows past that element.
  var receiverChain: [TouchReceiverElementPayload]?
  /// The bounded parent run read past an unnamed element that holds the target's frame (#5533):
  /// a child of the target can overflow it, and the target then sits above the cover. Reported
  /// apart from `receiverChain`, which keeps exactly the walk that ends at the cover.
  var receiverPastCover: [TouchReceiverElementPayload]?
}

private func decodeTouchReceiverRect(_ raw: Any?) -> SnapshotRect? {
  guard let rect = raw as? [String: Any],
    let x = (rect["x"] as? NSNumber)?.doubleValue,
    let y = (rect["y"] as? NSNumber)?.doubleValue,
    let width = (rect["width"] as? NSNumber)?.doubleValue,
    let height = (rect["height"] as? NSNumber)?.doubleValue
  else { return nil }
  return SnapshotRect(x: x, y: y, width: width, height: height)
}

/// The identified virtual accessibility container backed by a Metal canvas (e.g. PHPicker's
/// `photos_layout` `UIAccessibilityElement` over its `MTKView` surface).
struct TouchReceiverVirtualContainerPayload: Codable, Equatable {
  let identifier: String
  let rect: SnapshotRect

  init(identifier: String, rect: SnapshotRect) {
    self.identifier = identifier
    self.rect = rect
  }

  init?(_ entry: [String: Any]) {
    guard let identifier = entry["identifier"] as? String,
      !identifier.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let rect = decodeTouchReceiverRect(entry["rect"])
    else { return nil }
    self.identifier = identifier
    self.rect = rect
  }
}

/// One element of a `touchReceiver` chain, in screen points.
struct TouchReceiverElementPayload: Codable, Equatable {
  let identifier: String?
  let label: String?
  let rect: SnapshotRect
  let virtualContainer: TouchReceiverVirtualContainerPayload?
  /// Whether this is an accessibility element, which hides its descendants. Nil when unreported.
  let isElement: Bool?
  /// The element type as snapshots publish it. Nil when unreported.
  let type: String?

  init(
    identifier: String?,
    label: String?,
    rect: SnapshotRect,
    virtualContainer: TouchReceiverVirtualContainerPayload? = nil,
    isElement: Bool? = nil,
    type: String? = nil
  ) {
    self.identifier = identifier
    self.label = label
    self.rect = rect
    self.virtualContainer = virtualContainer
    self.isElement = isElement
    self.type = type
  }

  init?(_ entry: [String: Any]) {
    guard let rect = decodeTouchReceiverRect(entry["rect"]) else { return nil }
    self.identifier = entry["identifier"] as? String
    self.label = entry["label"] as? String
    self.rect = rect
    self.virtualContainer = (entry["virtualContainer"] as? [String: Any]).flatMap(
      TouchReceiverVirtualContainerPayload.init
    )
    self.isElement = entry["isElement"] as? Bool
    self.type = nil
  }
}

/// Mirrors the TS `FillVerificationTarget`; its nullable identity fields encode as explicit nulls.
struct TextEntryVerificationTargetPayload: Codable, Equatable {
  let resourceId: String?
  let className: String?
  let packageName: String?
  let rect: SnapshotRect

  enum CodingKeys: String, CodingKey {
    case resourceId, className, packageName, rect
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(resourceId, forKey: .resourceId)
    try container.encode(className, forKey: .className)
    try container.encode(packageName, forKey: .packageName)
    try container.encode(rect, forKey: .rect)
  }
}

/// `kind` mirrors the TS `SnapshotKeyboardBandFact`: "visible" carries `frame`, "unmeasurable"
/// carries `reason`, and "absent" carries nothing else to say. "visible" and "absent" also carry
/// `treeBound`, because both are read from the capture's own root snapshot. `frame` is in the
/// app's own orientation space — the same space `SnapshotGeometrySpace` publishes every node rect in
/// — so the daemon compares it against node rects without transforming either side (#2660).
struct KeyboardBandFactPayload: Codable, Equatable {
  let kind: String
  let frame: SnapshotRect?
  let reason: String?
  /// True when the fact was read from the capture's own root snapshot, the tree its nodes come from.
  var treeBound: Bool? = nil
}

/// `kind` mirrors the TS `IosSystemSurfaceKind` (e.g. "web-auth").
struct SystemSurfaceProvenancePayload: Codable {
  let bundleId: String
  let kind: String
}

struct SnapshotObservationPayload: Codable {
  var mode = "observe-only"
  var activationPerformed = false
  let appState: String
  var appStateSource = "xcuiapplication-state"
}

struct SnapshotQualityPayload: Codable {
  let nodes: [PresentedNode]
  let truncated: Bool
  let scope: String?

  init(nodes: [PresentedNode], truncated: Bool) {
    self.nodes = nodes
    self.truncated = truncated
    self.scope = nil
  }

  private enum CodingKeys: String, CodingKey {
    case nodes
    case truncated
    case scope
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(nodes, forKey: .nodes)
    try container.encode(truncated, forKey: .truncated)
    try container.encodeNil(forKey: .scope)
  }
}

/// Preserves the acquisition's viewport authority across the runner boundary.
struct SnapshotViewportPayload: Codable {
  let kind: String
  let rect: SnapshotRect?
  let reason: String?

  init(_ viewport: SnapshotViewport) {
    switch viewport {
    case .reported(let box, _):
      kind = "reported"
      rect = SnapshotRect(box.rect)
      reason = nil
    case .derived(let box):
      kind = "derived"
      rect = SnapshotRect(box.rect)
      reason = nil
    case .missing(let missingReason):
      kind = "missing"
      rect = nil
      reason = missingReason == .invalid ? "invalid" : "not-provided"
    }
  }
}

/// A runner failure the session-loss retry may recover from by re-resolving the target.
enum RetryableResponseFailure: Equatable {
  case targetAppUnavailable
}

/// A control that dismisses the screen, such as a modal's Close button. The identifier is absent when
/// the control has none. `pressBy` names the attribute no other button shares, which the host turns
/// into the selector that presses it.
struct DismissControlPayload: Codable, Equatable {
  enum PressBy: String, Codable {
    case label
    case identifier
  }

  let label: String
  let identifier: String?
  let pressBy: PressBy
}

struct ErrorPayload: Codable {
  var code: String?
  let message: String
  var hint: String?
  /// Runner-internal: read by `shouldRetryResponse` and never encoded, so the host's decoding of
  /// the error is unchanged.
  var retryableFailure: RetryableResponseFailure? = nil
  /// Only on an iOS `BACK_SWIPE_NO_CHANGE`: the dismiss controls in the top band the caller may press
  /// instead. Absent when there are none.
  var dismissControls: [DismissControlPayload]? = nil
  /// Only on an alert `accept` or `dismiss` choice refusal: the alert's title and its enabled
  /// buttons' labels, so the caller can name one with `--label`.
  var alertTitle: String? = nil
  var alertButtons: [String]? = nil
  /// Only on an iOS `BACK_SWIPE_UNVERIFIED` after a back button tap whose only visible effect was a
  /// new navigation bar title: that title before the tap and after it.
  var barTitleBefore: String? = nil
  var barTitleAfter: String? = nil
  /// Only on an iOS replacement `TEXT_ENTRY_MISMATCH` for a readable, unambiguous field: the
  /// settled read-back value. Absent when the field is unreadable or shows its placeholder string.
  var actual: String? = nil
  private enum CodingKeys: String, CodingKey {
    case code
    case message
    case hint
    case dismissControls
    case alertTitle
    case alertButtons
    case barTitleBefore
    case barTitleAfter
    case actual
  }

  static func targetAppUnavailable(bundleId: String?) -> ErrorPayload {
    let subject = bundleId.map { "app '\($0)'" } ?? "runner app"
    return ErrorPayload(
      message: "\(subject) is not available",
      retryableFailure: .targetAppUnavailable
    )
  }
}
