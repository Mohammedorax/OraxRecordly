import AppKit
import AVFoundation

// Drive the three screen flashes from the rendered audio clock, so the window
// and its own Core Audio output supply one independently measurable reference.
final class CalibrationWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

let application = NSApplication.shared
application.setActivationPolicy(.regular)
guard let screen = NSScreen.main else { exit(2) }
let frame = NSRect(x: screen.frame.minX, y: screen.frame.minY, width: 1920, height: 1080)
let window = CalibrationWindow(contentRect: frame, styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
window.title = "Recordly calibration movie"
window.titlebarAppearsTransparent = true
window.setFrame(frame, display: true)
window.backgroundColor = NSColor(white: 0.27, alpha: 1)
window.makeKeyAndOrderFront(nil)
application.activate(ignoringOtherApps: true)

let engine = AVAudioEngine()
let player = AVAudioPlayerNode()
engine.attach(player)
let file = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[1]))
engine.connect(player, to: engine.mainMixerNode, format: file.processingFormat)
let markers = [2.0, 150.0, 298.0]
let renderPeriod = Double(file.length) / file.processingFormat.sampleRate
let inspectionQueue = DispatchQueue(label: "calibration.audio.measure")
var observed = [Bool](repeating: false, count: markers.count)
player.installTap(onBus: 0, bufferSize: 1024, format: file.processingFormat) { buffer, clock in
    guard let samples = buffer.floatChannelData?[0],
          let position = player.playerTime(forNodeTime: clock) else { return }
    let time = Double(position.sampleTime) / position.sampleRate
    guard let index = markers.firstIndex(where: { time >= $0 - 0.05 && time <= $0 + 0.3 }) else { return }
    if (0..<Int(buffer.frameLength)).contains(where: { abs(samples[$0]) > 0.12 }) {
        inspectionQueue.async { observed[index] = true }
    }
}
engine.prepare()
try engine.start()
player.scheduleFile(file, at: nil)
let signal = CommandLine.arguments[2]
var started = false
var lit = false
var finishing = false
let timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 120, repeats: true) { polling in
    if !started {
        if FileManager.default.fileExists(atPath: signal) { started = true; player.play() }
        return
    }
    guard !finishing, let clock = player.lastRenderTime,
          let position = player.playerTime(forNodeTime: clock) else { return }
    let time = Double(position.sampleTime) / position.sampleRate
    let flash = markers.contains { time >= $0 && time < $0 + 0.25 }
    if flash != lit {
        lit = flash
        window.backgroundColor = flash ? .white : NSColor(white: 0.27, alpha: 1)
        window.display()
    }
    if time >= renderPeriod - 0.05 {
        finishing = true
        polling.invalidate()
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            let evidence = inspectionQueue.sync { observed }
            print("Core Audio playback tap verified calibration pulses at 2, 150, 298s:", evidence)
            guard evidence.allSatisfy({ $0 }) else { exit(3) }
            application.terminate(nil)
        }
    }
}
application.run()
