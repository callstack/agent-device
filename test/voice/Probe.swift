import AVFoundation
import UIKit

// Writes only measurements. Samples stay in the app's audio callback.
@main
final class Probe: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    let engine = AVAudioEngine()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let view = UIViewController()
        view.view.backgroundColor = .systemBackground
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = view
        window.makeKeyAndVisible()
        self.window = window
        let result = FileManager.default.temporaryDirectory.appendingPathComponent("levels.txt")
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement)
            try session.setActive(true)
            let node = engine.inputNode
            let format = node.outputFormat(forBus: 0)
            let rate = format.sampleRate
            FileManager.default.createFile(atPath: result.path, contents: nil)
            let log = try FileHandle(forWritingTo: result)
            node.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
                guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
                let count = Int(buffer.frameLength)
                var energy = 0.0
                var crossings = 0
                for i in 0..<count {
                    energy += Double(samples[i] * samples[i])
                    if i > 0 && samples[i-1] < 0 && samples[i] >= 0 { crossings += 1 }
                }
                let rms = sqrt(energy / Double(count))
                let hz = Double(crossings) * rate / Double(count)
                let row = "\(Double(count) / rate) \(rms) \(hz)\n"
                log.write(Data(row.utf8))
            }
            try engine.start()
        } catch {
            try? String(describing: error).write(to: result, atomically: true, encoding: .utf8)
        }
        return true
    }
}
