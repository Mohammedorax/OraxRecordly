import AppKit
import AVFoundation

let application = NSApplication.shared
application.setActivationPolicy(.regular)
guard let screen = NSScreen.main else { exit(2) }
final class CalibrationWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}
let frame = NSRect(x: screen.frame.minX, y: screen.frame.minY, width: 1920, height: 1080)
let window = CalibrationWindow(contentRect: frame, styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
window.title = "Recordly calibration movie"
window.titlebarAppearsTransparent = true
window.setFrame(frame, display: true)
window.level = .floating
let player = AVPlayer(url: URL(fileURLWithPath: CommandLine.arguments[1]))
let layer = AVPlayerLayer(player: player)
layer.videoGravity = .resizeAspect
layer.frame = window.contentView!.bounds
window.contentView!.wantsLayer = true
window.contentView!.layer!.addSublayer(layer)
window.makeKeyAndOrderFront(nil)
application.activate(ignoringOtherApps: true)
let token = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: player.currentItem, queue: .main) { _ in application.terminate(nil) }
let signal = CommandLine.arguments[2]
let timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { polling in
    if FileManager.default.fileExists(atPath: signal) { polling.invalidate(); player.play() }
}
application.run()
