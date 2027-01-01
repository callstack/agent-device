import AVFoundation
import CoreVideo
import Foundation

let outputURL = URL(fileURLWithPath: CommandLine.arguments[1])
let transformName = CommandLine.arguments[2]
// Optional frame times in ms, the last one being the end of the recording. Each frame then moves the
// red marker right, so a frame names itself, and the bottom rows are dark grey.
let customTimes = CommandLine.arguments.count > 3
  ? CommandLine.arguments[3].split(separator: ",").map { Int64($0)! } : nil
let frameTimes = customTimes.map { $0.dropLast().map { CMTime(value: $0, timescale: 1000) } }
  ?? (0..<36).map { CMTime(value: $0, timescale: 30) }
let width = 480
let height = 640
let writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
  AVVideoCodecKey: AVVideoCodecType.h264,
  AVVideoWidthKey: width,
  AVVideoHeightKey: height,
  // As phone recorders tag their captures.
  AVVideoColorPropertiesKey: [
    AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
    AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
    AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
  ],
])
switch transformName {
case "identity":
  input.transform = .identity
case "rot90-negative-origin":
  input.transform = CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: 0, ty: 0)
case "rot90-translated":
  input.transform = CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: CGFloat(height), ty: 0)
default:
  fatalError("Unknown fixture transform: \(transformName)")
}
let adaptor = AVAssetWriterInputPixelBufferAdaptor(
  assetWriterInput: input,
  sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB,
    kCVPixelBufferWidthKey as String: width,
    kCVPixelBufferHeightKey as String: height,
  ]
)
writer.add(input)
guard writer.startWriting() else { fatalError("Writer failed: \(String(describing: writer.error))") }
writer.startSession(atSourceTime: .zero)
for (frame, time) in frameTimes.enumerated() {
  let markerLeft = customTimes == nil ? 0 : frame * 100
  while !input.isReadyForMoreMediaData { Thread.sleep(forTimeInterval: 0.002) }
  var buffer: CVPixelBuffer?
  guard CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer) == kCVReturnSuccess,
    let buffer
  else { fatalError("Could not allocate fixture frame") }
  CVPixelBufferLockBaseAddress(buffer, [])
  let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
  let stride = CVPixelBufferGetBytesPerRow(buffer)
  for y in 0..<height {
    for x in 0..<width {
      let offset = y * stride + x * 4
      let redMarker = x >= markerLeft && x < markerLeft + 15 && y < 25
      base[offset] = 255
      let dark = customTimes != nil && y >= height - 40
      base[offset + 1] = dark ? 20 : 245
      base[offset + 2] = redMarker ? 30 : dark ? 20 : 245
      base[offset + 3] = redMarker ? 30 : dark ? 20 : 245
    }
  }
  CVPixelBufferUnlockBaseAddress(buffer, [])
  guard adaptor.append(buffer, withPresentationTime: time)
  else { fatalError("Append failed: \(String(describing: writer.error))") }
}
input.markAsFinished()
if let end = customTimes?.last { writer.endSession(atSourceTime: CMTime(value: end, timescale: 1000)) }
let finished = DispatchSemaphore(value: 0)
writer.finishWriting { finished.signal() }
guard finished.wait(timeout: .now() + 10) == .success, writer.status == .completed
else { fatalError("Finish failed: \(String(describing: writer.error))") }
