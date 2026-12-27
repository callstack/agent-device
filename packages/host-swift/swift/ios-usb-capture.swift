import AVFoundation
import CoreMediaIO
import Foundation

/// Records the screen of an iPhone or iPad connected by USB cable to an H.264 MP4, through the
/// CoreMediaIO screen-capture device macOS exposes for it (the source QuickTime Player records).
///
/// Usage: `ios-usb-capture --device-name <name> [--device-uid <uniqueID>]
/// [--exclude-device-uid <uniqueID>]... --output <path> --start-lock-path <path>
/// [--device-timeout-ms <n>] [--first-frame-timeout-ms <n>] [--start-lock-timeout-ms <n>]`.
///
/// The writer creates the output file when the first frame arrives and appends that frame at once. A
/// writer that refuses the first frame exits 8, so a file and a live helper are the readiness signal.
/// A capture device names only the device name, never its UDID. A name match opens the one capture
/// device with the device name that no `--exclude-device-uid` names, and refuses a name that two such
/// devices share rather than guess. The caller excludes the sources it knows belong to other devices.
/// With `--device-uid`, the helper waits for the capture device with that `uniqueID` and opens it
/// only while it has the device name. When that device has another name, or does not appear within
/// the device timeout, the helper tries a name match instead. Before the capture session starts, so
/// before the first frame, the helper prints `capture-source-uid <uniqueID>` on stdout for the
/// capture device that it opened.
///
/// Two helpers that discover and open capture devices at the same time can each receive the other
/// device's frames. With two iPhones connected, 4 of 6 simultaneous starts recorded the wrong phone
/// and 0 of 6 serialized starts did. Every helper therefore holds one start lock from discovery
/// until its first frame arrives. The caller passes one fixed lock path in a root-owned sticky
/// directory, so the lock serializes every helper on the Mac, whatever its user or HOME.
///
/// Recording begins when the writer appends the first frame. Until the capture session is set up,
/// SIGINT or SIGTERM ends the helper by that signal. Exit codes:
/// - 0: SIGINT or SIGTERM arrived after recording began; the file is finished.
/// - 2: invalid arguments.
/// - 3: no capture device with that `uniqueID` and name, and none that a name match finds, appeared
///   within the device timeout.
/// - 4: a name match found more than one capture device that is not excluded with that name.
/// - 5: no frame was written within the first-frame timeout or before SIGINT or SIGTERM; no file is usable.
/// - 6: macOS camera access is not authorized for the process that launched the recorder. The helper
///   checks before anything else and never asks for access.
/// - 7: the capture device disconnected or the session failed after recording began; the file is finished.
/// - 8: macOS refused to expose capture devices, or the capture session or the writer could not start,
///   or the writer refused the first frame.
/// - 9: another helper held the start lock for the whole start-lock timeout.
/// - 10: the writer failed after recording began; the file is not usable.
/// - 11: this user cannot use the file at the start-lock path: another account owns a lock file this
///   user cannot open, or the path is a link or not a regular file with one link.

enum CaptureExit: Int32 {
  case invalidArguments = 2
  case deviceNotFound = 3
  case deviceAmbiguous = 4
  case noFrames = 5
  case permissionDenied = 6
  case interrupted = 7
  case startFailed = 8
  case startBusy = 9
  case writeFailed = 10
  case startLockUnusable = 11
}

enum FinishOutcome {
  case finished
  case noFrames
  case writerFailed
}

struct CaptureOptions {
  let deviceName: String
  let deviceUid: String?
  let excludedUids: Set<String>
  let outputURL: URL
  let startLockPath: String
  let deviceTimeout: TimeInterval
  let firstFrameTimeout: TimeInterval
  let startLockTimeout: TimeInterval
}

/// A daemon that died leaves stderr with no reader; SIGPIPE is ignored, so a report never kills the
/// helper before it finishes the file.
func report(_ message: String) {
  fputs(message + "\n", stderr)
}

func fail(_ code: CaptureExit, _ message: String) -> Never {
  report(message)
  exit(code.rawValue)
}

func parseOptions(_ arguments: [String]) -> CaptureOptions {
  var values: [String: String] = [:]
  var excludedUids: Set<String> = []
  var index = 1
  while index < arguments.count {
    let key = arguments[index]
    guard key.hasPrefix("--"), index + 1 < arguments.count else {
      fail(.invalidArguments, "invalid argument: \(key)")
    }
    if key == "--exclude-device-uid" {
      excludedUids.insert(arguments[index + 1])
    } else {
      values[key] = arguments[index + 1]
    }
    index += 2
  }
  guard let name = values["--device-name"], !name.isEmpty,
    let output = values["--output"], !output.isEmpty,
    let lockPath = values["--start-lock-path"], lockPath.hasPrefix("/")
  else {
    fail(.invalidArguments, "--device-name, --output and an absolute --start-lock-path are required")
  }
  let uid = values["--device-uid"]
  if let uid, uid.isEmpty { fail(.invalidArguments, "invalid --device-uid") }
  func milliseconds(_ key: String, _ fallback: Double) -> TimeInterval {
    guard let text = values[key] else { return fallback / 1000 }
    guard let value = Double(text), value > 0 else { fail(.invalidArguments, "invalid \(key)") }
    return value / 1000
  }
  return CaptureOptions(
    deviceName: name,
    deviceUid: uid,
    excludedUids: excludedUids,
    outputURL: URL(fileURLWithPath: output),
    startLockPath: lockPath,
    deviceTimeout: milliseconds("--device-timeout-ms", 10_000),
    firstFrameTimeout: milliseconds("--first-frame-timeout-ms", 10_000),
    startLockTimeout: milliseconds("--start-lock-timeout-ms", 25_000)
  )
}

/// The host-wide start lock. Every user on the Mac shares it: another user's recording holds it until
/// its first frame, and a lock file that another account owns and does not let this user open fails
/// the start with `startLockUnusable`. Exit releases the lock, so a helper that fails during start
/// never strands it.
final class StartLock {
  private var descriptor: Int32 = -1

  func acquire(at path: String, within timeout: TimeInterval) {
    let directory = (path as NSString).deletingLastPathComponent
    var directoryStatus = stat()
    guard lstat(directory, &directoryStatus) == 0,
      directoryStatus.st_mode & S_IFMT == S_IFDIR,
      directoryStatus.st_uid == 0,
      directoryStatus.st_mode & S_ISVTX != 0
    else {
      fail(.startFailed, "the start lock directory \(directory) is not a root-owned sticky directory")
    }
    let opened = openLockFile(path)
    var fileStatus = stat()
    // A hard link that another user made to a file of this user has more than one link.
    guard fstat(opened, &fileStatus) == 0, fileStatus.st_mode & S_IFMT == S_IFREG,
      fileStatus.st_nlink == 1
    else {
      fail(.startLockUnusable, "the start lock \(path) is not a regular file with one link")
    }
    let deadline = Date().addingTimeInterval(timeout)
    while flock(opened, LOCK_EX | LOCK_NB) != 0 {
      if Date() >= deadline {
        fail(.startBusy, "another USB capture held the start lock for \(Int(timeout * 1000))ms")
      }
      usleep(50_000)
    }
    descriptor = opened
  }

  /// Opens the lock read-only, which is enough for flock and for a file another user created. Only the
  /// helper that creates the file sets its mode, so it never changes the mode of a file it did not create.
  private func openLockFile(_ path: String) -> Int32 {
    let flags = O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK
    while true {
      let created = open(path, flags | O_CREAT | O_EXCL, 0o644)
      if created >= 0 {
        // The umask can strip the open mode, and every user must be able to open the lock.
        guard fchmod(created, 0o644) == 0 else { failToOpen(path, errno) }
        return created
      }
      guard errno == EEXIST else { failToOpen(path, errno) }
      let existing = open(path, flags)
      if existing >= 0 { return existing }
      guard errno == ENOENT else { failToOpen(path, errno) }
    }
  }

  private func failToOpen(_ path: String, _ code: Int32) -> Never {
    let message = "could not open the start lock \(path): \(String(cString: strerror(code)))"
    switch code {
    case EACCES, EPERM, ELOOP: fail(.startLockUnusable, message)
    default: fail(.startFailed, message)
    }
  }

  func release() {
    guard descriptor >= 0 else { return }
    flock(descriptor, LOCK_UN)
    close(descriptor)
    descriptor = -1
  }
}

/// macOS hides iOS screen-capture devices from every process until that process opts in.
func allowScreenCaptureDevices() {
  var address = CMIOObjectPropertyAddress(
    mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
    mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
    mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain)
  )
  var allow: UInt32 = 1
  let status = CMIOObjectSetPropertyData(
    CMIOObjectID(kCMIOObjectSystemObject), &address, 0, nil,
    UInt32(MemoryLayout<UInt32>.size), &allow)
  guard status == noErr else {
    fail(.startFailed, "macOS refused to expose USB screen-capture devices (OSStatus \(status))")
  }
}

/// Never asks for access: a prompt would stop a recording that the caller started unattended.
func ensureCameraAccess() {
  guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
    fail(.permissionDenied, "macOS camera access is not authorized")
  }
}

func findCaptureDevice(_ options: CaptureOptions) -> AVCaptureDevice {
  let deadline = Date().addingTimeInterval(options.deviceTimeout)
  var learnedUid = options.deviceUid
  while true {
    let devices = AVCaptureDevice.DiscoverySession(
      deviceTypes: [.external], mediaType: .muxed, position: .unspecified
    ).devices
    if let uid = learnedUid, let learned = devices.first(where: { $0.uniqueID == uid }) {
      if learned.localizedName == options.deviceName { return learned }
      report("the USB capture device \(uid) is named \(learned.localizedName); matching by name")
      learnedUid = nil
    }
    let timedOut = Date() >= deadline
    if learnedUid == nil || timedOut {
      let matches = devices.filter {
        $0.localizedName == options.deviceName && !options.excludedUids.contains($0.uniqueID)
      }
      if matches.count > 1 {
        fail(.deviceAmbiguous, "\(matches.count) USB capture devices are named \(options.deviceName)")
      }
      if let device = matches.first { return device }
    }
    if timedOut {
      fail(.deviceNotFound, "no USB capture device for \(options.deviceName) appeared")
    }
    RunLoop.current.run(until: Date().addingTimeInterval(0.25))
  }
}

/// Owns the writer. Every member is touched only on `queue`.
final class CaptureWriter: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
  let queue = DispatchQueue(label: "agent-device.ios-usb-capture")
  private let outputURL: URL
  private let startLock: StartLock
  private var writer: AVAssetWriter?
  private var input: AVAssetWriterInput?
  private var dimensions = CMVideoDimensions(width: 0, height: 0)
  private var framesWritten = 0
  private var framesResized = 0
  private var framesLate = 0
  private var finished = false

  init(outputURL: URL, startLock: StartLock) {
    self.outputURL = outputURL
    self.startLock = startLock
  }

  var hasRecorded: Bool { framesWritten > 0 }

  func captureOutput(
    _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    if finished { return }
    guard let format = CMSampleBufferGetFormatDescription(sampleBuffer) else { return }
    let frameDimensions = CMVideoFormatDescriptionGetDimensions(format)
    if writer == nil {
      startWriting(dimensions: frameDimensions, at: sampleBuffer)
      startLock.release()
    }
    guard let input else { return }
    // An encoder session has one size; a rotated screen keeps the first size and its frames are dropped.
    guard frameDimensions.width == dimensions.width, frameDimensions.height == dimensions.height
    else {
      framesResized += 1
      return
    }
    guard input.isReadyForMoreMediaData else {
      framesLate += 1
      return
    }
    guard input.append(sampleBuffer) else {
      let cause = writer?.error?.localizedDescription ?? "unknown"
      if framesWritten == 0 { fail(.startFailed, "the MP4 writer refused the first frame: \(cause)") }
      fail(.writeFailed, "the MP4 writer failed after \(framesWritten) frames: \(cause)")
    }
    framesWritten += 1
  }

  private func startWriting(dimensions frameDimensions: CMVideoDimensions, at sampleBuffer: CMSampleBuffer) {
    let created: AVAssetWriter
    do {
      created = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
    } catch {
      fail(.startFailed, "could not create the MP4 writer: \(error.localizedDescription)")
    }
    let settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: Int(frameDimensions.width),
      AVVideoHeightKey: Int(frameDimensions.height),
    ]
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    videoInput.expectsMediaDataInRealTime = true
    guard created.canAdd(videoInput) else { fail(.startFailed, "the MP4 writer refused H.264 video") }
    created.add(videoInput)
    guard created.startWriting() else {
      fail(.startFailed, "the MP4 writer did not start: \(created.error?.localizedDescription ?? "unknown")")
    }
    created.startSession(atSourceTime: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    writer = created
    input = videoInput
    dimensions = frameDimensions
  }

  /// Finishes the file. A writer that holds no frame is cancelled, not finished.
  func finish() -> FinishOutcome {
    finished = true
    guard let writer, let input, framesWritten > 0 else {
      writer?.cancelWriting()
      return .noFrames
    }
    input.markAsFinished()
    let done = DispatchSemaphore(value: 0)
    writer.finishWriting { done.signal() }
    done.wait()
    guard writer.status == .completed else {
      report("the MP4 writer failed: \(writer.error?.localizedDescription ?? "unknown")")
      return .writerFailed
    }
    report(
      "recorded \(framesWritten) frames at \(dimensions.width)x\(dimensions.height); "
        + "dropped \(framesLate) the encoder was not ready for and \(framesResized) of another size")
    return .finished
  }
}

signal(SIGPIPE, SIG_IGN)
let options = parseOptions(CommandLine.arguments)
setvbuf(stdout, nil, _IOLBF, 0)
ensureCameraAccess()
let startLock = StartLock()
startLock.acquire(at: options.startLockPath, within: options.startLockTimeout)
allowScreenCaptureDevices()
let device = findCaptureDevice(options)

let session = AVCaptureSession()
let deviceInput: AVCaptureDeviceInput
do {
  deviceInput = try AVCaptureDeviceInput(device: device)
} catch {
  fail(.startFailed, "could not open the USB capture device: \(error.localizedDescription)")
}
guard session.canAddInput(deviceInput) else { fail(.startFailed, "the capture session refused the device") }
session.addInput(deviceInput)

let captureWriter = CaptureWriter(outputURL: options.outputURL, startLock: startLock)
let videoOutput = AVCaptureVideoDataOutput()
videoOutput.alwaysDiscardsLateVideoFrames = false
videoOutput.videoSettings = [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
]
videoOutput.setSampleBufferDelegate(captureWriter, queue: captureWriter.queue)
guard session.canAddOutput(videoOutput) else { fail(.startFailed, "the capture session refused video output") }
session.addOutput(videoOutput)

/// Stops the session and finishes the file. `finishedCode` is the exit code when the file is finished.
func stopAndExit(_ finishedCode: Int32) -> Never {
  session.stopRunning()
  switch captureWriter.queue.sync(execute: { captureWriter.finish() }) {
  case .finished: exit(finishedCode)
  case .noFrames: fail(.noFrames, "the recording stopped before a frame was written")
  case .writerFailed: exit(CaptureExit.writeFailed.rawValue)
  }
}

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
let stopSources = [SIGINT, SIGTERM].map { number -> DispatchSourceSignal in
  let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
  source.setEventHandler { stopAndExit(0) }
  source.resume()
  return source
}

let interruptions = [
  AVCaptureSession.runtimeErrorNotification, AVCaptureDevice.wasDisconnectedNotification,
].map { name in
  NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { notification in
    if name == AVCaptureDevice.wasDisconnectedNotification, notification.object as? AVCaptureDevice != device { return }
    report("USB capture ended: \(name.rawValue)")
    stopAndExit(CaptureExit.interrupted.rawValue)
  }
}

print("capture-source-uid \(device.uniqueID)")
session.startRunning()
DispatchQueue.main.asyncAfter(deadline: .now() + options.firstFrameTimeout) {
  if !captureWriter.queue.sync(execute: { captureWriter.hasRecorded }) {
    session.stopRunning()
    fail(.noFrames, "no frame from the USB capture device was written; wake and unlock the device")
  }
}
// AVFoundation posts its notifications, the disconnect among them, from the main run loop, which
// dispatchMain never runs. The main run loop also drains the main queue. CFRunLoopRun returns when
// the run loop has no sources; the loop keeps the helper from falling through to exit 0.
withExtendedLifetime((stopSources, interruptions)) {
  while true { CFRunLoopRun() }
}
