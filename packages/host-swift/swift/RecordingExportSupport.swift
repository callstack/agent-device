import AVFoundation
import Foundation

/// Shared mechanics for recording post-processing scripts (overlay burn-in).
/// Each script keeps its own argument grammar and export-quality policy; this file owns the
/// error vocabulary, flag-value reading, composition assembly, and the bounded export wait.

enum RecordingScriptError: Error, CustomStringConvertible {
  case invalidArgs(String)
  case missingVideoTrack
  case exportFailed(String)
  case frameWriteFailed(String)

  var description: String {
    switch self {
    case .invalidArgs(let message):
      return message
    case .frameWriteFailed(let message):
      return message
    case .missingVideoTrack:
      return "Input video does not contain a video track."
    case .exportFailed(let message):
      return message
    }
  }
}

func recordingOptionValue(_ arguments: [String], _ nextIndex: Int, _ flag: String) throws -> String {
  guard nextIndex < arguments.count else {
    throw RecordingScriptError.invalidArgs("\(flag) requires a value")
  }
  return arguments[nextIndex]
}

func removeStaleOutput(_ outputURL: URL) throws {
  if FileManager.default.fileExists(atPath: outputURL.path) {
    try FileManager.default.removeItem(at: outputURL)
  }
}

func sourceVideoTrack(of asset: AVURLAsset) throws -> AVAssetTrack {
  guard let track = asset.tracks(withMediaType: .video).first else {
    throw RecordingScriptError.missingVideoTrack
  }
  return track
}

/// What to subtract from a sample's own time, which is all a passthrough reader reports, to get the
/// time it shows at: encoders start the media late to make room for reordered frames, and an edit
/// list hides that. Returns nil when the edit list is not one plain shift.
func mediaTimeOffset(of track: AVAssetTrack) -> CMTime? {
  let edits = track.segments.filter { !$0.isEmpty }.map(\.timeMapping)
  guard edits.count == 1, let edit = edits.first,
    abs(edit.source.duration.seconds - edit.target.duration.seconds) < 0.01
  else { return nil }
  return edit.source.start - edit.target.start
}

/// When each frame of `track` starts to show, in decode order. Returns nil when the edit list does
/// more than shift the track.
func shownFrameTimes(of track: AVAssetTrack) throws -> [CMTime]? {
  guard let mediaOffset = mediaTimeOffset(of: track) else { return nil }
  guard let asset = track.asset else { throw RecordingScriptError.missingVideoTrack }
  let reader = try AVAssetReader(asset: asset)
  let output = AVAssetReaderSampleReferenceOutput(track: track)
  reader.add(output)
  reader.startReading()
  var times: [CMTime] = []
  while let sample = output.copyNextSampleBuffer() {
    let time = CMSampleBufferGetPresentationTimeStamp(sample)
    if time.isNumeric { times.append(time - mediaOffset) }
  }
  guard reader.status == .completed else {
    throw RecordingScriptError.exportFailed(
      reader.error?.localizedDescription ?? "Failed to read the recording's frame times.")
  }
  return times
}

/// Copies `timeRanges` of `videoTrack` back to back into a fresh composition, carrying the optional
/// audio track along when present. The caller owns any `preferredTransform` policy: overlay re-applies it
/// through a video-composition layer instruction instead of propagating the source transform.
func makeRecordingComposition(
  asset: AVURLAsset,
  videoTrack: AVAssetTrack,
  timeRanges: [CMTimeRange]
) throws -> AVMutableComposition {
  let composition = AVMutableComposition()
  guard let compositionVideoTrack = composition.addMutableTrack(
    withMediaType: .video,
    preferredTrackID: kCMPersistentTrackID_Invalid
  ) else {
    throw RecordingScriptError.exportFailed("Failed to create composition video track.")
  }
  try compositionVideoTrack.insertTimeRanges(
    timeRanges.map { NSValue(timeRange: $0) },
    of: timeRanges.map { _ in videoTrack },
    at: .zero
  )

  if let sourceAudioTrack = asset.tracks(withMediaType: .audio).first,
     let compositionAudioTrack = composition.addMutableTrack(
       withMediaType: .audio,
       preferredTrackID: kCMPersistentTrackID_Invalid
     ) {
    try? compositionAudioTrack.insertTimeRanges(
      timeRanges.map { NSValue(timeRange: $0) },
      of: timeRanges.map { _ in sourceAudioTrack },
      at: .zero
    )
  }
  return composition
}

func makeRecordingExporter(
  _ composition: AVAsset,
  presetName: String,
  outputURL: URL,
  videoComposition: AVMutableVideoComposition? = nil
) throws -> AVAssetExportSession {
  guard let exporter = AVAssetExportSession(asset: composition, presetName: presetName) else {
    throw RecordingScriptError.exportFailed("Failed to create export session.")
  }
  exporter.outputURL = outputURL
  exporter.outputFileType = .mp4
  exporter.videoComposition = videoComposition
  exporter.shouldOptimizeForNetworkUse = true
  return exporter
}

/// How long an export may run when the caller names no budget of its own.
let defaultRecordingExportTimeoutSeconds: Double = 120

/// Bounded asynchronous export: signals completion through a semaphore and cancels after
/// `timeoutSeconds` so a wedged or slow encoder cannot hang the recording pipeline past the
/// caller's own timeout budget.
func runRecordingExport(
  _ exporter: AVAssetExportSession,
  timeoutSeconds: Double = defaultRecordingExportTimeoutSeconds,
  timeoutMessage: String,
  failureMessage: String
) throws {
  let semaphore = DispatchSemaphore(value: 0)
  exporter.exportAsynchronously {
    semaphore.signal()
  }
  if semaphore.wait(timeout: .now() + timeoutSeconds) == .timedOut {
    exporter.cancelExport()
    throw RecordingScriptError.exportFailed(timeoutMessage)
  }

  if exporter.status != .completed {
    throw RecordingScriptError.exportFailed(exporter.error?.localizedDescription ?? failureMessage)
  }
}
