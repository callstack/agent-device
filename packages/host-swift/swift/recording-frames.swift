import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Extracts the frames at the requested presentation times from a recording and writes each one as
/// a PNG, then prints a JSON manifest naming the time each returned image actually carries.
///
/// The caller owns the sampling grid: it passes an explicit, bounded list of times, so this script
/// never walks a whole clip. `--times` is the whole job description, which keeps the amount of
/// decoding, the bytes on disk, and the wall clock all bounded by the request rather than by the
/// recording's length.
///
/// Reported times are the generator's *actual* return times, not the ones that were asked for. A
/// decoder answers a request with the frame it holds at that moment; the manifest says which frame
/// that was, so nothing downstream can print a requested time as though it had been decoded.

struct FrameManifest: Encodable {
  struct Frame: Encodable {
    let index: Int
    let requestedTimeMs: Double
    let actualTimeMs: Double
    let width: Int
    let height: Int
    let path: String
  }

  struct Skipped: Encodable {
    let index: Int
    let requestedTimeMs: Double
    let reason: String
  }

  let inputPath: String
  let durationMs: Double
  let frames: [Frame]
  let skipped: [Skipped]
}

/// Entry point: `@main` because multi-file swiftc compilation reserves top-level statements for
/// `main.swift`, which cannot be shared per-script.
@main
enum RecordingFrames {
  static func main() {
    do {
      try run()
    } catch {
      fputs("recording-frames: \(error)\n", stderr)
      exit(1)
    }
  }
}

func run() throws {
  let arguments = Array(CommandLine.arguments.dropFirst())
  let inputURL = URL(fileURLWithPath: try requiredOption(arguments, "--input"))
  let outputDirectoryURL = URL(fileURLWithPath: try requiredOption(arguments, "--output-dir"), isDirectory: true)
  let requestedTimesMs = try parseTimes(try requiredOption(arguments, "--times"))
  let maxWidth = try parseMaxWidth(optionValue(arguments, "--max-width"))

  try FileManager.default.createDirectory(at: outputDirectoryURL, withIntermediateDirectories: true)

  let asset = AVURLAsset(url: inputURL)
  let videoTrack = try sourceVideoTrack(of: asset)
  let durationMs = max(0, asset.duration.seconds * 1000)

  let generator = AVAssetImageGenerator(asset: asset)
  generator.appliesPreferredTrackTransform = true
  generator.maximumSize = CGSize(width: maxWidth, height: maxWidth)
  generator.requestedTimeToleranceBefore = .zero
  generator.requestedTimeToleranceAfter = .zero

  // Distinct requests can show the same frame: they round to one tick, or the screen was still
  // between them. The generator fails with "Cannot Decode" when a batch asks twice for a frame that
  // is not a key frame. So decode each frame once and write a separate file for every original
  // index, regardless of callback order.
  let shownTimes = try shownFrameTimes(of: videoTrack)?.sorted() ?? []
  let indices = Dictionary(grouping: requestedTimesMs.indices) { index in
    let time = CMTime(seconds: requestedTimesMs[index] / 1000, preferredTimescale: 600)
    guard time < asset.duration else { return time }
    return shownTimes.last { $0 <= time } ?? time
  }
  let batch = FrameBatch()
  generator.generateCGImagesAsynchronously(forTimes: indices.keys.sorted().map(NSValue.init(time:))) {
    requestedTime, image, actualTime, result, error in
    batch.condition.lock()
    defer { batch.condition.unlock() }
    guard batch.failure == nil else { return }
    do {
      guard let matches = indices[requestedTime] else {
        throw RecordingScriptError.exportFailed("Decoder returned an unexpected request time")
      }
      for index in matches {
        try autoreleasepool {
          try batch.record(
            index: index, requestedTimeMs: requestedTimesMs[index], outputDirectoryURL: outputDirectoryURL,
            image: image, actualTime: actualTime, result: result, error: error
          )
        }
      }
    } catch {
      batch.failure = error
    }
    batch.condition.signal()
  }

  batch.condition.lock()
  while batch.failure == nil && batch.frames.count + batch.skipped.count < requestedTimesMs.count {
    batch.condition.wait()
  }
  batch.condition.unlock()
  if let failure = batch.failure {
    generator.cancelAllCGImageGeneration()
    throw failure
  }

  let manifest = FrameManifest(
    inputPath: inputURL.path,
    durationMs: durationMs,
    frames: batch.frames.sorted { $0.index < $1.index },
    skipped: batch.skipped.sorted { $0.index < $1.index }
  )
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys]
  FileHandle.standardOutput.write(try encoder.encode(manifest))
}

private final class FrameBatch {
  let condition = NSCondition()
  var failure: Error?
  var frames: [FrameManifest.Frame] = []
  var skipped: [FrameManifest.Skipped] = []

  func record(
    index: Int, requestedTimeMs: Double, outputDirectoryURL: URL,
    image: CGImage?, actualTime: CMTime, result: AVAssetImageGenerator.Result, error: Error?
  ) throws {
    guard result == .succeeded, let cgImage = image else {
      skipped.append(
        FrameManifest.Skipped(
          index: index,
          requestedTimeMs: requestedTimeMs,
          reason: error.map { String(describing: $0) } ?? "Decoder returned no image"
        )
      )
      return
    }

    // A frame the decoder cannot place on the timeline is not a frame at 0 ms. Writing it would
    // label a mid-clip moment as the opening one, so the sample goes unanswered instead and the
    // manifest says so.
    guard CMTIME_IS_VALID(actualTime), actualTime.timescale != 0 else {
      skipped.append(
        FrameManifest.Skipped(
          index: index,
          requestedTimeMs: requestedTimeMs,
          reason: "Decoder returned no presentation time for this frame"
        )
      )
      return
    }

    let outputURL = outputDirectoryURL.appendingPathComponent(frameFileName(index: index))
    do {
      try writePNG(cgImage: cgImage, to: outputURL)
    } catch {
      // A frame the decoder produced but storage refused is a failed run, not a moment the
      // recording has nothing to show: reporting it as skipped would let a partial sheet claim
      // to cover the clip.
      try? FileManager.default.removeItem(at: outputURL)
      throw RecordingScriptError.frameWriteFailed(
        "Could not write frame \(index) at \(requestedTimeMs)ms to \(outputURL.path): \(error)"
      )
    }

    frames.append(
      FrameManifest.Frame(
        index: index,
        requestedTimeMs: requestedTimeMs,
        actualTimeMs: CMTimeGetSeconds(actualTime) * 1000,
        width: cgImage.width,
        height: cgImage.height,
        path: outputURL.path
      )
    )
  }
}

func requiredOption(_ arguments: [String], _ flag: String) throws -> String {
  guard let index = arguments.firstIndex(of: flag) else {
    throw RecordingScriptError.invalidArgs("Missing \(flag)")
  }
  return try recordingOptionValue(arguments, index + 1, flag)
}

func optionValue(_ arguments: [String], _ flag: String) -> String? {
  guard let index = arguments.firstIndex(of: flag), index + 1 < arguments.count else {
    return nil
  }
  return arguments[index + 1]
}

func parseTimes(_ value: String) throws -> [Double] {
  let parts = value.split(separator: ",", omittingEmptySubsequences: true)
  guard !parts.isEmpty else {
    throw RecordingScriptError.invalidArgs("--times must be a comma-separated list of milliseconds")
  }
  return try parts.map { part in
    guard let parsed = Double(part), parsed.isFinite, parsed >= 0 else {
      throw RecordingScriptError.invalidArgs("Invalid sample time: \(part)")
    }
    return parsed
  }
}

func parseMaxWidth(_ value: String?) throws -> Int {
  guard let value else { return 360 }
  guard let parsed = Int(value), parsed > 0 else {
    throw RecordingScriptError.invalidArgs("Invalid --max-width: \(value)")
  }
  return parsed
}

func frameFileName(index: Int) -> String {
  String(format: "frame-%04d.png", index)
}

func writePNG(cgImage: CGImage, to url: URL) throws {
  guard let destination = CGImageDestinationCreateWithURL(
    url as CFURL,
    UTType.png.identifier as CFString,
    1,
    nil
  ) else {
    throw RecordingScriptError.exportFailed("Failed to open PNG destination for \(url.lastPathComponent)")
  }
  CGImageDestinationAddImage(destination, cgImage, nil)
  guard CGImageDestinationFinalize(destination) else {
    throw RecordingScriptError.exportFailed("Failed to encode PNG for \(url.lastPathComponent)")
  }
}
