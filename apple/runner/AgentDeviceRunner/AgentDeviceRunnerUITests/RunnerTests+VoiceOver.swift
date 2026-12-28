import XCTest
import AgentDeviceSnapshotPresentation

extension Command {
  var needsVoiceOverForeground: Bool {
#if os(iOS) && compiler(>=6.4)
    if #available(iOS 27.0, *) { return command == .voiceover }
#endif
    return false
  }
}

extension RunnerTests {
  var voiceOverAppUnavailable: Response {
    Response(ok: false, error: ErrorPayload(
      code: RunnerWireErrorCode.voiceoverAppNotForeground,
      message: "Could not confirm the session app is full screen without a blocking system prompt.",
      hint: "Check for a system prompt and bring the session app to full screen."
    ))
  }

  @MainActor
  func executeVoiceOver(command: Command) throws -> Response {
#if os(iOS) && compiler(>=6.4)
    if #available(iOS 27.0, *) {
      guard let target = voiceOverForegroundApp(command) else { return voiceOverAppUnavailable }
      let service = XCUIDevice.shared.voiceOverService
      let speech = service.isEnabled ? try voiceOverSpeech(service) : nil
      guard voiceOverTargetIsClear(target) else { return voiceOverAppUnavailable }
      let enabled = service.isEnabled
      return Response(ok: true, data: DataPayload(enabled: enabled, speech: enabled ? speech : nil))
    }
#endif
    return unsupportedResponse(message: "VoiceOver requires iOS or iPadOS 27 or later and a runner built with Swift 6.4 or later", hint: nil)
  }
}

#if os(iOS) && compiler(>=6.4)
@available(iOS 27.0, *)
extension RunnerTests {
  @MainActor
  private func voiceOverSpeech(_ service: XCUIVoiceOverService) throws -> String? {
    do {
      return try service.currentSpeech().utterance.trimmedNonEmpty
    } catch let error as XCUIVoiceOverService.Error
      where error.code == .noSpeech || (error.code == .notRunning && !service.isEnabled) {
      return nil
    }
  }

  @MainActor
  private func voiceOverForegroundApp(_ command: Command) -> XCUIApplication? {
    guard command.appBundleId?.trimmedNonEmpty != nil else { return nil }
    let target = resolveAppWithoutActivation(command: command)
    return ownsVoiceOverScreen(target) ? target : nil
  }

  // Foreground state alone also admits apps sharing a display.
  @MainActor
  private func ownsVoiceOverScreen(_ target: XCUIApplication) -> Bool {
    guard target.state == .runningForeground else { return false }
    var evidence = RunnerFullScreenEvidence.unknown
    _ = Self.fullScreenFrame(of: target, soleScreenSize: { .zero }, evidence: &evidence)
    guard evidence == .unknown else { return evidence == .fillsScreen }

    // Physical devices can omit the primary AX app. Require a full-screen XCTest
    // frame and an independent hit test in the target process on the only display.
    guard let portraitSize = soleDisplayPortraitSize(), let appFrame = heldAppFrame(app: target),
      let screen = SystemOverlayOwnershipPolicy.fullScreenGeometry(
        frame: appFrame,
        interfaceOrientation: capturedInterfaceOrientation(app: target),
        portraitSize: portraitSize
      ),
      let pid = Self.processIdentifier(of: target)
    else { return false }
    let frame = screen.windowOnScreen.rect
    let center = screen.digitizerPoint(from: SurfacePoint(CGPoint(x: frame.midX, y: frame.midY)))
    return RunnerAXSnapshotBridge.processIdentifierOfElement(at: center) == pid
      && target.state == .runningForeground
  }

  @MainActor
  private func voiceOverTargetIsClear(_ target: XCUIApplication) -> Bool {
    do {
      let deadline = Date().addingTimeInterval(systemModalProbeBudget)
      return try firstBlockingSystemModal(in: springboard, deadline: deadline) == nil && ownsVoiceOverScreen(target)
    } catch {
      return false
    }
  }
}
#endif
