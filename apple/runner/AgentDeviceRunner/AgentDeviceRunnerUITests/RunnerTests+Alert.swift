import XCTest
import AgentDeviceSnapshotPresentation

extension RunnerTests {
  struct RunnerAlert {
    let root: XCUIElement
    let ownerApp: XCUIApplication
    let actions: [XCUIElement]
    let source: AlertSurfaceSource
    /// The window hosting a blocking system modal; nil routes through `ownerApp`.
    let window: XCUIElement?
    /// The window's screen frame, carried from placement so the labeled acquisition normalizes its
    /// reported frame without another window read. Nil when the alert has no window.
    let windowFrame: CGRect?

    init(
      root: XCUIElement,
      ownerApp: XCUIApplication,
      actions: [XCUIElement],
      source: AlertSurfaceSource,
      window: XCUIElement?,
      windowFrame: CGRect? = nil
    ) {
      self.root = root
      self.ownerApp = ownerApp
      self.actions = actions
      self.source = source
      self.window = window
      self.windowFrame = windowFrame
    }
  }

  enum AlertResolution {
    case absent
    /// Required alert acquisition did not establish presence or absence.
    case unresolved
    case notActionable
    case resolved(RunnerAlert)
  }

  static let defaultAlertCommandTimeout: TimeInterval = 10

  /// One recovery sentence for every alert failure that activated nothing, so the refusal in
  /// `handleAlert` and the unactivated `alertVerificationResponse` branches cannot drift apart.
  static let alertNoButtonActivatedHint =
    "No alert button was activated. Inspect the current alert before deciding on an action."

  static let alertUnresolvedHint =
    "Alert could not finish reading the current prompt state. Inspect it with screenshot, then snapshot -i, and press @ref on the visible button."

  static func alertCommandTimeout(timeoutMs: Double?) -> TimeInterval {
    guard let timeoutMs, timeoutMs.isFinite else { return defaultAlertCommandTimeout }
    return max(0.001, timeoutMs / 1000)
  }

  @MainActor
  func resolveAlert(app activeApp: XCUIApplication, deadline: Date) -> AlertResolution {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
    if let override = alertResolutionOverrideForTesting {
      return override(deadline)
    }
#endif
    do {
#if !os(macOS)
      switch resolveBlockingSystemModal(deadline: deadline) {
      case .absent: break
      case .unresolved: return .unresolved
      case .resolved(let alert): return .resolved(alert)
      }
#endif
      let state = try readModalValue(deadline: deadline) { activeApp.state }
      guard state != .unknown else { return .unresolved }
      guard state != .notRunning else { return .absent }
      if let alert = try firstExistingElement(in: readModalElements(deadline: deadline) {
        activeApp.alerts.allElementsBoundByIndex
      }, deadline: deadline) {
        return try resolveAppAlert(root: alert, ownerApp: activeApp, source: .appAlert, deadline: deadline)
      }
      if let dialog = try firstExistingElement(in: readModalElements(deadline: deadline) {
        activeApp.otherElements.matching(identifier: AlertSurface.safariDialogIdentifier).allElementsBoundByIndex
      }, deadline: deadline) {
        return try resolveAppAlert(root: dialog, ownerApp: activeApp, source: .safariDialog, deadline: deadline)
      }
      if let popup = try firstDismissPopup(in: activeApp, deadline: deadline) {
        return try resolveAppAlert(root: popup, ownerApp: activeApp, source: .dismissPopup, deadline: deadline)
      }
      return .absent
    } catch {
      return .unresolved
    }
  }

  /// The alert an explicit label may address: the system-modal host's own blocking modal only. An
  /// app's own alert, Safari dialog or popover is never a target, and a modal mirrored from a
  /// remote host has no boundary the runner can prove, so it stays unresolved.
  @MainActor
  func resolveSystemAlert(deadline: Date) -> AlertResolution {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
    if let override = alertResolutionOverrideForTesting {
      return override(deadline)
    }
#endif
#if os(macOS)
    return .absent
#else
    switch resolveBlockingSystemModal(deadline: deadline) {
    case .absent: return .absent
    case .unresolved: return .unresolved
    case .resolved(let alert): return alert.ownerApp === systemModalHostApp ? .resolved(alert) : .unresolved
    }
#endif
  }

  private func resolveAppAlert(
    root: XCUIElement, ownerApp: XCUIApplication, source: AlertSurfaceSource, deadline: Date
  ) throws -> AlertResolution {
    let actions = try readModalActions(in: root, deadline: deadline)
    guard !actions.isEmpty else { return .notActionable }
    return .resolved(RunnerAlert(root: root, ownerApp: ownerApp, actions: actions, source: source, window: nil))
  }

  /// `label` is the exact label of the button `accept` or `dismiss` activates instead of the ranked
  /// English labels. `launchConfirmationOnly` limits `accept` to the marked launch confirmation and
  /// presses its open button by that button's label, in the simulator's language.
  @MainActor
  func handleAlert(
    _ alert: RunnerAlert,
    action: String,
    label: String? = nil,
    deadline: Date,
    launchConfirmationOnly: Bool = false
  ) throws -> Response {
    if action == "accept" || action == "dismiss" {
      let launchOnly = action == "accept" && launchConfirmationOnly
      let selection: AlertButtonSelection
      let buttonLabel: String?
      do {
        if launchOnly {
          guard let openLabel = try launchConfirmationOpenLabel(alert, deadline: deadline) else {
            return alertNotLaunchConfirmationResponse()
          }
          buttonLabel = openLabel
        } else {
          buttonLabel = label
        }
        selection = try chooseAlertButton(alert, action: action, label: buttonLabel, deadline: deadline)
      } catch ModalReadFailure.deadlineExceeded {
        return alertVerificationResponse(.timedOut, action: action, activated: false)
      } catch is AlertChangedBeforeTap {
        let refusal = alertChangedBeforeTapResponse(action: action)
        return launchOnly ? launchOnlyRefusal(refusal, deadline: deadline) : refusal
      } catch {
        return alertUnresolvedResponse()
      }
      let button: XCUIElement
      let chosenLabel: String
      let acquiredFrame: CGRect?
      let carriedPresentation: AlertSurfacePresentation?
      switch selection {
      case .button(let chosen, let chosenAs):
        button = chosen
        chosenLabel = chosenAs
        acquiredFrame = nil
        carriedPresentation = nil
      case .labeledButton(let chosen, let chosenAs, let acquired, let presentation):
        button = chosen
        chosenLabel = chosenAs
        acquiredFrame = acquired
        carriedPresentation = presentation
      case .refused(let ambiguous, let labels):
        let refusal = alertChoiceRefusal(
          alert, action: action, label: buttonLabel, ambiguous: ambiguous, labels: labels, deadline: deadline
        )
        return launchOnly ? launchOnlyRefusal(refusal, deadline: deadline) : refusal
      }
      guard Date() < deadline else {
        return alertVerificationResponse(.timedOut, action: action, activated: false)
      }
      // A labeled selection's baseline is the acquisition snapshot's presentation — the same
      // snapshot as its button facts — so a replacement prompt that appears after acquisition is
      // measured against the original, not re-baselined onto. Every other selection reads the
      // current presentation.
      guard let original = carriedPresentation ?? captureAlertPresentation(alert.root) else {
        return alertVerificationResponse(.unconfirmed, action: action, activated: false)
      }
      let observesApplicationRoot = alert.root.elementType == .application
      guard Date() < deadline else {
        return alertVerificationResponse(.timedOut, action: action, activated: false)
      }
      guard waitUntilAlertButtonHittable(button, deadline: deadline) else {
        return alertVerificationResponse(.timedOut, action: action, activated: false)
      }
      // A labeled selection taps and matches the frame its report presented: a target that moved
      // after acquisition fails the handoff instead of re-baselining the tap onto it. An
      // unlabeled selection has no report frame and reads the button's live frame.
      let buttonFrame = acquiredFrame ?? button.frame
      guard Date() < deadline else {
        return alertVerificationResponse(.timedOut, action: action, activated: false)
      }
#if !os(tvOS)
      guard !buttonFrame.isEmpty else {
        return alertVerificationResponse(.unconfirmed, action: action, activated: false)
      }
#endif
      // Read last, after every wait above, so an alert that replaced the confirmation meanwhile is
      // not the one tapped.
      if launchOnly {
        do {
          guard try launchConfirmationOpenLabel(alert, deadline: deadline) == chosenLabel else {
            return alertNotLaunchConfirmationResponse()
          }
        } catch ModalReadFailure.deadlineExceeded {
          return alertVerificationResponse(.timedOut, action: action, activated: false)
        } catch {
          return alertUnresolvedResponse()
        }
      }
      NSLog(
        "AGENT_DEVICE_RUNNER_ALERT_ACTIVATION action=%@ label=%@ frame=(%.1f,%.1f,%.1f,%.1f) point=(%.1f,%.1f)",
        action,
        button.label,
        buttonFrame.origin.x, buttonFrame.origin.y, buttonFrame.size.width, buttonFrame.size.height,
        buttonFrame.midX, buttonFrame.midY
      )
      // The hittable read above is this activation's readiness gate, so XCTest's pre-synthesis waits
      // add nothing and can cost more than the command has: the tap would land after the deadline
      // expired and the alert would be answered by a button the caller was told nothing about
      // (#2546). The post-tap settle stays, because the verification below reads the alert this tap
      // replaces; an alert that dismisses and presents an identical replacement passes through a
      // window with no alert, and a first read landing there reports a dismissal nothing proved.
      // The alert can be replaced while the command waits, at the same query index, or move. At the
      // handoff to the event, after the destination is prepared, the alert must still present as it
      // did when the button was chosen, and the button must still be the only enabled match, hittable
      // at the same frame; otherwise no event is sent.
      let selectionIsCurrent = {
        self.alertSelectionIsCurrent(
          alert, button: button, label: chosenLabel, requiresUniqueLabel: buttonLabel != nil,
          original: original, frame: buttonFrame, deadline: deadline
        )
      }
      let activation: RunnerInteractionOutcome?
      do {
        activation = try activateAlertButton(
          alert, button: button, action: action, frame: buttonFrame, deadline: deadline,
          selectionIsCurrent: selectionIsCurrent
        )
      } catch is AlertChangedBeforeTap {
        // The final selection check reads through a deadline and reports a read that spent it as
        // "changed"; the deadline owns an expiry, so a spent budget is reported as the deadline it
        // is, before any dispatch.
        guard Date() < deadline else {
          return alertVerificationResponse(.timedOut, action: action, activated: false)
        }
        let refusal = alertChangedBeforeTapResponse(action: action)
        return launchOnly ? launchOnlyRefusal(refusal, deadline: deadline) : refusal
      }
      guard let outcome = activation else {
        return alertVerificationResponse(.timedOut, action: action, activated: false)
      }
      if let response = unsupportedResponse(for: outcome) {
        return response
      }
      while true {
        sleepFor(min(0.2, max(0, deadline.timeIntervalSinceNow)))
        guard let verification = RunnerAlertVerification.verify(
          original: original,
          observation: observeAlert(
            in: alert.ownerApp,
            source: alert.source,
            observesApplicationRoot: observesApplicationRoot,
            deadline: deadline
          )
        ) else { continue }
        // A button the caller named answers only when its alert is gone; changed content proves
        // nothing about it. The launch accept keeps the ranked rule: the shell can show a queued
        // prompt, such as a permission prompt, in the confirmation's place once it is answered.
        let confirmed = label != nil && verification == .presentationChanged ? .unconfirmed : verification
        return alertVerificationResponse(confirmed, action: action, activated: true)
      }
    }

    let items: [String]
    do {
      items = try readModalValue(deadline: deadline) {
        alert.actions.map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) }
      }
    } catch {
      return alertUnresolvedResponse()
    }
    guard let title = alertTitle(alert, deadline: deadline) else { return alertUnresolvedResponse() }
    return Response(
      ok: true,
      data: DataPayload(
        message: title,
        items: items,
        launchConfirmationPrompt: marksLaunchConfirmation(alert, title: title, items: items) ? true : nil
      )
    )
  }

  /// Reads the alert this command would tap and returns its open button's label when it is the
  /// marked launch confirmation, so an automatic accept cannot answer an alert that replaced the
  /// confirmation the host checked. A read failure is thrown, not reported as a different alert.
  @MainActor
  func launchConfirmationOpenLabel(_ alert: RunnerAlert, deadline: Date) throws -> String? {
    let items = try readModalValue(deadline: deadline) {
      alert.actions.map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) }
    }
    guard let title = alertTitle(alert, deadline: deadline) else { throw ModalReadFailure.deadlineExceeded }
    return launchConfirmationOpenLabel(alert, title: title, items: items)
  }

  /// The launch confirmation is the system-modal host's own modal. An app alert can carry the same
  /// wording and buttons, and `open` accepts a marked alert, so the mark needs the host source too.
  func marksLaunchConfirmation(_ alert: RunnerAlert, title: String, items: [String]) -> Bool {
    launchConfirmationOpenLabel(alert, title: title, items: items) != nil
  }

  /// The marked confirmation's open label in the simulator's language. Unlabeled `accept` and
  /// `dismiss` keep ranking English labels on it, like on any other alert.
  func launchConfirmationOpenLabel(_ alert: RunnerAlert, title: String, items: [String]) -> String? {
    Self.launchConfirmationOpenLabel(
      source: alert.source,
      ownerIsSystemModalHost: alert.ownerApp === systemModalHostApp,
      prompt: .system,
      title: title,
      items: items
    )
  }

  /// The one marking rule, split from the reads above so the host lane can prove it without a
  /// screen: only the platform's own system-modal host's blocking modal is the launch confirmation,
  /// and only that prompt's wording names the open button.
  static func launchConfirmationOpenLabel(
    source: AlertSurfaceSource,
    ownerIsSystemModalHost: Bool,
    prompt: RunnerLaunchConfirmationPrompt,
    title: String,
    items: [String]
  ) -> String? {
    guard source == .blockingSystemModal, ownerIsSystemModalHost else { return nil }
    return prompt.openLabel(title: title, buttons: items)
  }

  /// A launch-only accept that tapped nothing because the alert changed reads the system-modal
  /// host's current modal. When it is a readable alert other than the confirmation, such as a
  /// permission prompt that replaced it, the refusal is `ALERT_NOT_LAUNCH_CONFIRMATION`, which
  /// `open` reads as that alert. Otherwise the refusal stays as it was.
  @MainActor
  func launchOnlyRefusal(_ refusal: Response, deadline: Date) -> Response {
#if os(macOS)
    return refusal
#else
    guard case .resolved(let current) = resolveBlockingSystemModal(deadline: deadline) else { return refusal }
    do {
      return try launchConfirmationOpenLabel(current, deadline: deadline) == nil
        ? alertNotLaunchConfirmationResponse()
        : refusal
    } catch {
      return refusal
    }
#endif
  }

  func alertNotLaunchConfirmationResponse() -> Response {
    Response(ok: false, error: ErrorPayload(
      code: RunnerWireErrorCode.alertNotLaunchConfirmation,
      message: "alert is not the launch confirmation",
      hint: RunnerTests.alertNoButtonActivatedHint
    ))
  }

  @MainActor
  func activateAlertButton(
    _ alert: RunnerAlert,
    button: XCUIElement,
    action: String,
    frame: CGRect,
    deadline: Date,
    selectionIsCurrent: () -> Bool = { true }
  ) throws -> RunnerInteractionOutcome? {
    var outcome: RunnerInteractionOutcome?
    var activationError: Error?
    withUIInterruptionHandlingDisabledIfSupported(alert.ownerApp) {
      withBoundedInteractionIdleTimeoutIfSupported(alert.ownerApp, waits: .preEventSkipped) {
        guard Date() < deadline else { return }
#if !os(tvOS)
        guard !frame.isEmpty else { return }
#endif
#if os(iOS)
        let postEventWaitSelector = NSSelectorFromString("_waitForQuiescenceAsPreEvent:")
        guard alert.ownerApp.responds(to: postEventWaitSelector) else {
          outcome = .unsupported(
            message: "alert activation could not wait for post-event quiescence",
            hint: "Inspect the current alert before deciding whether to act again."
          )
          return
        }
        var hostContext: SynthesizedCoordinateContext?
        if let window = alert.window {
          // Never fall back to the owner app's first window: on a foldable it can be another panel.
          guard let context = SynthesizedCoordinateContext(
            validating: surfaceGeometry(windowFrame: safely("ALERT_WINDOW", CGRect.null) { window.frame }, app: alert.ownerApp),
            windowSource: .resolved(window, fillsSoleScreen: false),
            accessibilityHealth: mainOwned.accessibilityHealth
          ) else {
            outcome = .unsupported(
              message: "alert activation could not read the window hosting the alert",
              hint: "Inspect the current alert before deciding whether to act again."
            )
            return
          }
          hostContext = context
        }
        guard selectionIsCurrent() else {
          activationError = AlertChangedBeforeTap()
          return
        }
        let attempt: RunnerInteractionOutcome?
        do {
          attempt = try synthesizedTapAt(
            app: alert.ownerApp,
            x: frame.midX,
            y: frame.midY,
            context: hostContext,
            deadline: deadline
          )
        } catch let refusal as RunnerUnsupportedOperationRefusal where refusal.kind == .gestureNotSent {
          outcome = .unsupported(message: refusal.message, hint: refusal.hint)
          return
        } catch {
          activationError = error
          return
        }
        switch attempt {
        case .performed?:
          typealias WaitForQuiescence = @convention(c) (NSObject, Selector, Bool) -> Void
          let waitForQuiescence = unsafeBitCast(
            alert.ownerApp.method(for: postEventWaitSelector),
            to: WaitForQuiescence.self
          )
          waitForQuiescence(alert.ownerApp, postEventWaitSelector, false)
          outcome = .performed
        case .unsupported(let message, _)?, .notDispatched(let message, _)?:
          outcome = .unsupported(
            message: message,
            hint: "Inspect the current alert before deciding whether to act again."
          )
        case nil:
          break
        }
#else
        guard selectionIsCurrent() else {
          activationError = AlertChangedBeforeTap()
          return
        }
        do {
          outcome = try activateElement(app: alert.ownerApp, element: button, action: "alert \(action)", resolvedFrame: frame)
        } catch {
          activationError = error
        }
#endif
      }
    }
    if let activationError { throw activationError }
    return outcome
  }

  /// Before each event XCTest looks for SpringBoard elements over the target and hands them to its
  /// interruption handler, which waits up to 15 s for a notification banner to leave and taps a
  /// button of its own choosing on any other alert. An alert command answers exactly the alert it
  /// resolved, with the button it chose, before its deadline, so it opts out of both.
  func withUIInterruptionHandlingDisabledIfSupported(_ target: XCUIApplication, operation: () -> Void) {
    let key = "doesNotHandleUIInterruptions"
    guard target.responds(to: NSSelectorFromString("setDoesNotHandleUIInterruptions:")) else {
      operation()
      return
    }
    let previous = target.value(forKey: key) as? NSNumber
    target.setValue(true, forKey: key)
    defer { target.setValue(previous?.boolValue ?? false, forKey: key) }
    operation()
  }

  func alertUnresolvedResponse() -> Response {
    Response(ok: false, error: ErrorPayload(
      code: RunnerWireErrorCode.alertUnresolved,
      message: "alert could not finish reading the current prompt state",
      hint: Self.alertUnresolvedHint
    ))
  }

  private func firstExistingElement(in elements: [XCUIElement], deadline: Date) throws -> XCUIElement? {
    try elements.first { element in
      try readModalValue(deadline: deadline) { isVisibleElement(element) }
    }
  }

  /// The marker is matched inside XCTest's query, so the screen is read once per query. Reading each
  /// descendant instead costs one round trip per element, and on a screen whose tree changes while
  /// it is read (a loading web view) each vanished element adds XCTest's retry cycle. `containing`
  /// also matches a window that is itself the marker.
  ///
  /// The window also holds the screen behind the popup, so the answer is the parent of the last dismiss
  /// region, as in `AlertSurface.candidates`. The walk goes down one level at a time because a query over
  /// all descendants does not answer in tree order.
  private func firstDismissPopup(in app: XCUIApplication, deadline: Date) throws -> XCUIElement? {
    guard let window = try firstExistingElement(in: readModalElements(deadline: deadline, {
      app.windows.containing(Self.dismissPopupMarker).allElementsBoundByIndex
    }), deadline: deadline) else { return nil }
    var (popup, region) = (window, window)
    while let next = try readModalElements(deadline: deadline, {
      region.children(matching: .any).containing(Self.dismissPopupMarker).allElementsBoundByIndex
    }).last { (popup, region) = (region, next) }
    return popup
  }

  private static let dismissPopupMarker = NSPredicate(
    format: "label MATCHES[c] %@ OR identifier MATCHES[c] %@",
    AlertSurface.dismissPopupMarkerPattern,
    AlertSurface.dismissPopupMarkerPattern
  )

  enum AlertButtonSelection {
    /// The button to activate and the label it was chosen under, for an unlabeled choice. The
    /// handoff reads the button's live frame.
    case button(XCUIElement, label: String)
    /// A labeled choice: the button, the label it was chosen under, the frame its report
    /// presented, and the acquisition snapshot's presentation of the modal root. The handoff taps
    /// and matches that frame, so a target that moved after acquisition fails instead of
    /// re-baselining the tap onto it, and uses that presentation as the baseline a replacement
    /// prompt is measured against. The presentation is nil when the scope is not the modal root.
    case labeledButton(XCUIElement, label: String, acquiredFrame: CGRect, presentation: AlertSurfacePresentation?)
    /// No button was activated. `labels` are the enabled buttons' labels the choice read.
    case refused(ambiguous: Bool, labels: [String])
  }

  func chooseAlertButton(_ alert: RunnerAlert, action: String, label: String? = nil, deadline: Date) throws -> AlertButtonSelection {
    if let label {
      return try chooseLabeledAlertButton(alert, label: label, deadline: deadline)
    }
    let buttons = try readModalValue(deadline: deadline) { alert.actions.filter { $0.exists && $0.isEnabled } }
    let labels = try readModalValue(deadline: deadline) {
      buttons.map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) }
    }
    switch RunnerAlertButtonChoice.choice(for: labels, action: action) {
    case .chosen(let index): return .button(buttons[index], label: labels[index])
    case .unrecognized: return .refused(ambiguous: false, labels: labels)
    case .ambiguous: return .refused(ambiguous: true, labels: labels)
    }
  }

  /// The labeled acquisition reads the alert's buttons once: one snapshot reports every button's
  /// label, frame and enabled state, and one query resolves the chosen label to its live handle.
  /// The per-attribute queries it replaced cost a host round trip each and outlasted the
  /// command's budget on a busy phone (#5793). A read that raises, or lands past the deadline,
  /// fails the acquisition like any modal read: the choice is never made from a partial report.
  private func chooseLabeledAlertButton(
    _ alert: RunnerAlert, label: String, deadline: Date
  ) throws -> AlertButtonSelection {
    let scope = try modalButtonScope(
      in: alert.root, host: alert.source == .blockingSystemModal ? systemModalHost : nil, deadline: deadline
    )
    let acquired = try reportedAlertButtons(in: scope, deadline: deadline)
    let enabled = AlertButtonAcquisition.enabledButtons(from: acquired.reports)
    let labels = enabled.map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) }
    // The acquisition snapshot's presentation is the alert's only when the scope is the alert root;
    // a narrower scope (a PineBoard pane) presents its own subtree, so the handoff falls back.
    let scopePresentation = scope === alert.root ? acquired.presentation : nil
    switch RunnerAlertButtonChoice.choice(for: labels, label: label) {
    case .unrecognized: return .refused(ambiguous: false, labels: labels)
    case .ambiguous: return .refused(ambiguous: true, labels: labels)
    case .chosen(let index):
      let chosen = enabled[index]
      // The reported frame is in the modal host window's content space; the live frame and the
      // tap are in the screen's space. Normalize it into the screen's space exactly once, by the
      // placement-time host window frame carried on the alert — never the app's origin. Without a
      // window frame, the reported frame is kept: an unknown origin is never invented.
      let chosenFrame = SnapshotContentTranslation.screenSpaceFrame(
        chosen.frame, windowFrame: alert.windowFrame
      )
      let handles = try readModalElements(deadline: deadline) {
        scope.descendants(matching: .button)
          .matching(NSPredicate(format: "label == %@", chosen.label))
          .allElementsBoundByIndex
      }
      // The query answers by label alone: a disabled twin listed first, or a same-label button
      // that moved since the report, answers too. The handle must be the button the report
      // named — enabled, at the frame it presented — or the target changed before the tap and
      // the acquisition reports that, rather than letting a changed target become the tap's
      // baseline. A candidate read that raises or runs past the deadline fails the acquisition
      // as itself; it is not a changed target.
      guard let button = try handles.first(where: { candidate in
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
        if let override = alertButtonCandidateReadForTesting {
          return try override(candidate, chosenFrame, deadline)
        }
#endif
        return try readModalValue(deadline: deadline) {
          candidate.isEnabled && candidate.frame == chosenFrame
        }
      }) else { throw AlertChangedBeforeTap() }
      return .labeledButton(button, label: labels[index], acquiredFrame: chosenFrame, presentation: scopePresentation)
    }
  }

  /// One snapshot read of the alert's button scope, answering the button facts and the scope's
  /// presentation from that same snapshot in one host round trip.
  private func reportedAlertButtons(in scope: XCUIElement, deadline: Date) throws -> ReportedAlertButtons {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
    if let override = alertButtonReportsForTesting { return try override(scope, deadline) }
#endif
    return try snapshotAlertButtonReports(in: scope, deadline: deadline)
  }

  /// The acquisition's one snapshot read: its walk into button facts and into the scope's
  /// presentation, so the handoff baseline and the button facts come from the same snapshot.
  func snapshotAlertButtonReports(in scope: XCUIElement, deadline: Date) throws -> ReportedAlertButtons {
    guard Date() < deadline else { throw ModalReadFailure.deadlineExceeded }
    let (snapshot, exception) = catchingObjCException(fallback: nil as XCUIElementSnapshot?) {
      try? scope.snapshot()
    }
    // A read that spent the budget is a timeout, not a query failure: the deadline is judged
    // before a nil answer is classified.
    guard Date() < deadline else { throw ModalReadFailure.deadlineExceeded }
    guard exception == nil, let snapshot else { throw ModalReadFailure.queryFailed }
    var reports: [AlertButtonReport] = []
    // The walk is bounded by the same deadline, checked before each node: a tree read on a busy
    // host cannot outlast the command's budget.
    func collect(_ node: XCUIElementSnapshot) throws {
      guard Date() < deadline else { throw ModalReadFailure.deadlineExceeded }
      if node.elementType == .button {
        reports.append(AlertButtonReport(label: node.label, frame: node.frame, isEnabled: node.isEnabled))
      }
      for child in node.children { try collect(child) }
    }
    try collect(snapshot)
    return ReportedAlertButtons(
      reports: reports, presentation: AlertSurface.presentation(of: alertSurfaceNode(snapshot))
    )
  }

  /// The labeled acquisition's one snapshot read: the reported button facts and the presentation of
  /// the acquired scope, from the same snapshot. The caller uses the presentation as the handoff
  /// baseline only when the scope is the alert root.
  struct ReportedAlertButtons {
    let reports: [AlertButtonReport]
    let presentation: AlertSurfacePresentation?
  }

  /// The alert still presents what it presented when the button was chosen, and the button is still
  /// enabled and hittable under the chosen label at the same frame. A named button must also still be
  /// the only enabled match. An application root, such as a remote host, presents the whole host, so
  /// only the button is compared there.
  ///
  /// The labeled route answers its presentation comparison and its unique-label frame check from one
  /// snapshot read per check — the same one-snapshot reader the acquisition made (#5793): the
  /// check's button facts are the report's, not per-attribute live queries. The chosen button's own
  /// live read stays as the tap target's gate.
  private func alertSelectionIsCurrent(
    _ alert: RunnerAlert, button: XCUIElement, label: String, requiresUniqueLabel: Bool,
    original: AlertSurfacePresentation, frame: CGRect, deadline: Date
  ) -> Bool {
    if requiresUniqueLabel {
      let host = alert.source == .blockingSystemModal ? systemModalHost : nil
      guard let scope = try? modalButtonScope(in: alert.root, host: host, deadline: deadline),
        let reported = try? reportedAlertButtons(in: scope, deadline: deadline)
      else { return false }
      if alert.root.elementType != .application {
        // The scope's snapshot answers the root's presentation only when the scope is the root; a
        // narrower scope (a PineBoard pane) keeps the root's own read, the baseline its
        // acquisition carried no presentation for either.
        let presentation = scope === alert.root ? reported.presentation : captureAlertPresentation(alert.root)
        guard presentation == original else { return false }
      }
      // The reported frames are in the modal host window's content space, like the acquisition's:
      // normalize them into the screen's space exactly once, by the same placement-time window
      // frame, before comparing to the screen-space frame the acquisition named.
      let matchingFrames = AlertButtonAcquisition.enabledButtons(from: reported.reports)
        .filter { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) == label }
        .map { SnapshotContentTranslation.screenSpaceFrame($0.frame, windowFrame: alert.windowFrame) }
      guard matchingFrames == [frame] else { return false }
    } else if alert.root.elementType != .application {
      guard captureAlertPresentation(alert.root) == original else { return false }
    }
    return (try? readModalValue(deadline: deadline) {
      button.exists && button.isEnabled && button.isHittable && button.frame == frame
        && button.label.trimmingCharacters(in: .whitespacesAndNewlines) == label
    }) ?? false
  }

  struct AlertChangedBeforeTap: Error {}

  func alertChangedBeforeTapResponse(action: String) -> Response {
    Response(ok: false, error: ErrorPayload(
      code: RunnerWireErrorCode.alertButtonNotFound,
      message: "alert \(action) found the alert changed before the tap",
      hint: "\(RunnerTests.alertNoButtonActivatedHint) Read the current alert with alert get."
    ))
  }

  /// The choice refused before any activation, so this discloses dispatched: no like the runner's
  /// other pre-run refusals. It names the alert and its buttons, so the caller can pick one.
  func alertChoiceRefusal(
    _ alert: RunnerAlert, action: String, label: String?, ambiguous: Bool, labels: [String], deadline: Date
  ) -> Response {
    let message: String
    let nextStep: String
    if let label {
      message = ambiguous
        ? "alert \(action) found several enabled buttons labeled \"\(label)\""
        : "alert \(action) found no enabled button labeled \"\(label)\""
      nextStep = ambiguous
        ? "Take snapshot -i and press the intended button by @ref."
        : "Pick a label from details.alertButtons, or read the current alert with alert get."
    } else {
      message = ambiguous ? "alert \(action) found buttons that rank equally" : "alert \(action) recognized no button label"
      nextStep = unlabeledAlertNextStep(alert, action: action)
    }
    var error = ErrorPayload(
      code: ambiguous ? RunnerWireErrorCode.alertButtonAmbiguous : RunnerWireErrorCode.alertButtonNotFound,
      message: message,
      hint: "\(RunnerTests.alertNoButtonActivatedHint) \(nextStep)"
    )
    error.alertTitle = alertTitle(alert, deadline: deadline) ?? "Alert"
    error.alertButtons = labels
    return Response(ok: false, error: error)
  }

  private func unlabeledAlertNextStep(_ alert: RunnerAlert, action: String) -> String {
    if alert.ownerApp === systemModalHostApp {
      return "Pick the intended button from details.alertButtons and run alert \(action) --label \"<button>\"."
    }
    let pressByRef = "Take snapshot -i and press the intended button by @ref"
    return alert.source == .dismissPopup
      ? "\(pressByRef). To close the popup without a button, take a screenshot and press an empty point outside the popup."
      : "\(pressByRef)."
  }

  /// Nil when the read outlasted the deadline. A read that raises answers "Alert".
  private func alertTitle(_ alert: RunnerAlert, deadline: Date) -> String? {
    guard Date() < deadline else { return nil }
    let title = safely("ALERT_TITLE", "Alert") {
      preferredAlertTitle(alert.root, buttons: alert.actions, deadline: deadline)
    }
    return Date() < deadline ? title : nil
  }

  /// The alert's own title: the first non-empty static text inside the alert that is neither a
  /// button nor alert chrome, then the alert element's own label, then the first labelled
  /// descendant that is not a button or chrome. An alert presents its copy as static text, so the
  /// static-text read answers a root that carries host chrome whose accessibility label is not the
  /// alert's title (a SpringBoard sheet over the Home Screen includes the page readout).
  private func preferredAlertTitle(_ element: XCUIElement, buttons: [XCUIElement], deadline: Date) -> String {
    let buttonLabels = Set(buttons.map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
    let isButtonLabel: (String) -> Bool = { buttonLabels.contains($0.lowercased()) }
    func query(_ fetch: () -> [XCUIElement]) -> [XCUIElement] {
      Date() < deadline ? safeElementsQuery(fetch) : []
    }
    if let text = firstAlertText(
      query { element.staticTexts.allElementsBoundByIndex }, deadline: deadline, isButtonLabel: isButtonLabel
    ) {
      return text
    }
    guard Date() < deadline else { return "Alert" }
    let label = element.label.trimmingCharacters(in: .whitespacesAndNewlines)
    if !label.isEmpty && !isGenericAlertLabel(label) {
      return label
    }
    if let text = firstAlertText(
      query { element.descendants(matching: .any).allElementsBoundByIndex },
      deadline: deadline,
      isButtonLabel: isButtonLabel
    ) {
      return text
    }
    return "Alert"
  }

  private func firstAlertText(
    _ elements: [XCUIElement],
    deadline: Date,
    isButtonLabel: (String) -> Bool
  ) -> String? {
    for element in elements {
      guard Date() < deadline else { return nil }
      let text = element.label.trimmingCharacters(in: .whitespacesAndNewlines)
      if text.isEmpty || isGenericAlertLabel(text) || isButtonLabel(text) {
        continue
      }
      if element.elementType == .navigationBar || actionableTypes.contains(element.elementType) {
        continue
      }
      return text
    }
    return nil
  }

  private func isGenericAlertLabel(_ label: String) -> Bool {
    let normalized = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return AlertSurface.isDismissPopupMarker(normalized) ||
      normalized.hasPrefix("vertical scroll bar") ||
      normalized.hasPrefix("horizontal scroll bar") ||
      normalized == "tab bar"
  }

  private func isVisibleElement(_ element: XCUIElement) -> Bool {
    element.exists && !element.frame.isNull && !element.frame.isEmpty
  }

  // A snapshot can expose an alert's button a beat before the owning app has made it
  // hittable, and a starved host delays the app's layout and hit-testing further. This
  // activation is not repeated, so a tap issued into that window is dropped, the
  // presentation never changes, and the whole budget rides an unchanged alert to
  // `ALERT_DEADLINE_EXCEEDED` with no button ever activated. Spend the deadline waiting
  // for a fresh hittable read instead of spending it on a dropped tap. The hittable read
  // is itself a synchronous query a starved host can complete past the deadline, so a read
  // that lands late forfeits rather than buys back the one activation.
  @MainActor
  private func waitUntilAlertButtonHittable(_ button: XCUIElement, deadline: Date) -> Bool {
    while Date() < deadline {
      if probeAlertButtonHittable(button, deadline: deadline) {
        return Date() < deadline
      }
      sleepFor(min(0.1, max(0, deadline.timeIntervalSinceNow)))
    }
    return false
  }

  @MainActor
  private func probeAlertButtonHittable(_ button: XCUIElement, deadline: Date) -> Bool {
#if AGENT_DEVICE_RUNNER_UNIT_TESTS
    if let override = alertButtonHittabilityProbeOverrideForTesting {
      return override(deadline)
    }
#endif
    return safely("ALERT_BUTTON_HITTABLE", false) { button.exists && button.isHittable }
  }
}
